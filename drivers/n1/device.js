'use strict';

const Homey = require('homey');

/**
 * Lepro N1 (Neon LED strip).
 *
 * Reverse-engineered from the Lepro Android app v1.0.9.270
 * (com.lepro.home). The N1 is an RGBIC strip WITHOUT a white channel:
 * every N1 variant (N1-3, N1-5, N1-6, N1-10, N1-PRO-*) is listed in
 * AIOTSeriesType.noWhiteSeriesList, so the app hides the white/temperature
 * picker for it. Homey therefore only offers on/off, dim and solid color.
 *
 * DP Code table (identifiers cross-checked against
 * com.lepro.iotCore.mqtt.model.AIotDpType):
 *   d1  = switch_led           int 0/1                (DpSwitchLedValue)
 *   d2  = work mode            int 0 = white, 1 = color, 2 = scene, 3 = music
 *   d5  = colour_data          12-hex string: hue(0-360) + sat(0-1000) + val(0-1000),
 *                              each as 4-hex-digit zero-padded. val doubles as
 *                              brightness while in color mode.
 *   d3/d4 = bright_value / temp_value — reported by the firmware but not
 *           usable (no white LEDs), so they are ignored here.
 *   d50 = neon_effect          RGBIC DIY effect string (native-encoded, not used here)
 *   d52 = neon_bright          RGBIC effect brightness
 *
 * The Android app queries the N1 with: online, d1, d2, d3, d4, d5, d50, d52
 * (MqttConnectionPool), and sets solid color via
 * AIotUtils.colourValue() -> DpColourValue(d2=1, d5).
 *
 * From Homey, the N1 uses:
 *   on/off  -> d1
 *   dim     -> d5 val component in color mode; d52 in scene mode
 *   color   -> d5 (with d2 = 1)
 **/
const DP_CODES = {
  ON_OFF: 'd1',
  WORK_MODE: 'd2',
  COLOR_HSV: 'd5',
  EFFECT_BRIGHTNESS: 'd52',
};

const WORK_MODE_COLOR = 1;
const WORK_MODE_SCENE = 2;

function encodeHsv(hue, sat, val) {
  const h = clamp(hue, 0, 360).toString(16).padStart(4, '0');
  const s = clamp(sat, 0, 1000).toString(16).padStart(4, '0');
  const v = clamp(val, 0, 1000).toString(16).padStart(4, '0');
  return (h + s + v).toUpperCase();
}

function decodeHsv(hex) {
  return {
    hue: parseInt(hex.slice(0, 4), 16),
    sat: parseInt(hex.slice(4, 8), 16),
    val: parseInt(hex.slice(8, 12), 16),
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

module.exports = class LeproDevice extends Homey.Device {

  async onInit() {
    this.deviceId = this.getData().id; // `did` from the driver's device list
    this.log('Init Lepro N1 device', this.getName(), 'did:', this.deviceId);

    // Local cache of last-known HSV so a single-capability change (e.g.
    // just hue) can be combined with the other two values when publishing
    // d5, rather than clobbering sat/val with stale defaults.
    this._state = {
      hue: 0,
      sat: 1000,
      val: 1000,
      workMode: WORK_MODE_COLOR,
    };

    this._onMessage = this._onMessage.bind(this);
    this.homey.app.events.on('device:message', this._onMessage);

    if (this.hasCapability('onoff')) {
      this.registerCapabilityListener('onoff', this._setOnOff.bind(this));
    }
    if (this.hasCapability('dim')) {
      this.registerCapabilityListener('dim', this._setDim.bind(this));
    }
    if (this.hasCapability('light_hue')) {
      this.registerCapabilityListener('light_hue', this._setHue.bind(this));
    }
    if (this.hasCapability('light_saturation')) {
      this.registerCapabilityListener('light_saturation', this._setSaturation.bind(this));
    }

    // Refresh status on every MQTT (re)connect. Covers both the normal case
    // (device inits before the app's MQTT client connects) and the race
    // where the app already connected a moment earlier — in that case
    // `mqttConnected` is already true, so request immediately instead of
    // waiting for an event that already fired.
    this._onMqttConnect = () => {
      this.homey.app.subscribeDevice(this.deviceId);
      this._requestStatus();
    };
    this.homey.app.events.on('mqtt:connect', this._onMqttConnect);
    if (this.homey.app.mqttConnected) {
      this._onMqttConnect();
    }

    this._pollInterval = this.homey.setInterval(() => {
      this._requestStatus();
    }, 5 * 60 * 1000); // every 5 minutes
  }

  async onDeleted() {
    this.homey.app.events.off('device:message', this._onMessage);
    this.homey.app.events.off('mqtt:connect', this._onMqttConnect);
    this.homey.app.unsubscribeDevice(this.deviceId);
    if (this._pollInterval) {
      this.homey.clearInterval(this._pollInterval);
    }
  }

  async _setOnOff(value) {
    this.homey.app.publishSet(this.deviceId, { [DP_CODES.ON_OFF]: value ? 1 : 0 });
  }

  async _setDim(value) {
    const brightness = clamp(value * 1000, 0, 1000);
    if (this._state.workMode === WORK_MODE_SCENE) {
      this.homey.app.publishSet(this.deviceId, {
        [DP_CODES.EFFECT_BRIGHTNESS]: brightness,
      });
      return;
    }

    // The N1 has no white channel, so solid-color brightness lives in d5.
    this._state.val = brightness;
    await this._publishColorMode();
  }

  async _setHue(value) {
    this._state.hue = clamp(value * 360, 0, 360);
    await this._publishColorMode();
  }

  async _setSaturation(value) {
    this._state.sat = clamp(value * 1000, 0, 1000);
    await this._publishColorMode();
  }

  async _publishColorMode() {
    this.homey.app.publishSet(this.deviceId, {
      [DP_CODES.WORK_MODE]: WORK_MODE_COLOR,
      [DP_CODES.COLOR_HSV]: encodeHsv(this._state.hue, this._state.sat, this._state.val),
    });
  }

  _requestStatus() {
    try {
      this.homey.app.publishGet(this.deviceId, {});
    } catch (err) {
      this.log('Could not request status yet (MQTT not ready):', err.message);
    }
  }

  _onMessage({ deviceId, topic, payload }) {
    if (String(deviceId) !== String(this.deviceId)) return;
    if (this._availabilityTimeout) {
      this.homey.clearTimeout(this._availabilityTimeout);
      this._availabilityTimeout = null;
    }
    this.setAvailable().catch((err) => this.error(err));

    const dp = payload && payload.d ? payload.d : payload;
    if (!dp || typeof dp !== 'object') return;

    if (DP_CODES.WORK_MODE in dp) {
      this._state.workMode = Number(dp[DP_CODES.WORK_MODE]);
    }

    if (DP_CODES.ON_OFF in dp && this.hasCapability('onoff')) {
      this.setCapabilityValue('onoff', !!dp[DP_CODES.ON_OFF]).catch((err) => this.error(err));
    }

    // d4 (temp_value) is deliberately ignored: the N1 has no white channel.

    if (DP_CODES.EFFECT_BRIGHTNESS in dp
      && this._state.workMode === WORK_MODE_SCENE
      && this.hasCapability('dim')) {
      this.setCapabilityValue('dim', Number(dp[DP_CODES.EFFECT_BRIGHTNESS]) / 1000)
        .catch((err) => this.error(err));
    }

    if (DP_CODES.COLOR_HSV in dp) {
      const { hue, sat, val } = decodeHsv(dp[DP_CODES.COLOR_HSV]);
      this._state.hue = hue;
      this._state.sat = sat;
      this._state.val = val;
      if (this.hasCapability('light_hue')) {
        this.setCapabilityValue('light_hue', hue / 360).catch((err) => this.error(err));
      }
      if (this.hasCapability('light_saturation')) {
        this.setCapabilityValue('light_saturation', sat / 1000).catch((err) => this.error(err));
      }
      // Only sync dim from the color value while the strip is in a solid
      // color mode (d2 = 1); in scene/music modes (d2 = 2/3) the brightness
      // reported in d5 does not reflect the DIY effect brightness (d52).
      if (this.hasCapability('dim')
        && this._state.workMode === WORK_MODE_COLOR) {
        this.setCapabilityValue('dim', val / 1000).catch((err) => this.error(err));
      }
    }
  }

};
