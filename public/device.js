// Keep in sync with the range accepted by src/worker.js.
export const minBpm = 25;
export const maxBpm = 250;
export const plausible = (bpm) =>
  Number.isInteger(bpm) && bpm >= minBpm && bpm <= maxBpm;

export function readBpm(value) {
  if (!value || value.byteLength < 2) return null;
  if (value.getUint8(0) & 1)
    return value.byteLength >= 3 ? value.getUint16(1, true) : null;
  return value.getUint8(1);
}

export class HeartSensor {
  generation = 0;
  active = false;
  constructor(onSample, onChange) {
    this.onSample = onSample;
    this.onChange = onChange;
    this.measure = (e) => {
      const bpm = readBpm(e.target.value);
      if (plausible(bpm)) onSample(bpm);
    };
    this.lost = () => this.stop("手环已断开");
  }
  async connect() {
    if (!navigator.bluetooth)
      throw new Error("请使用支持蓝牙的 Chrome 或 Edge 浏览器");
    const version = ++this.generation;
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: ["heart_rate"] }],
    });
    if (version !== this.generation) return;
    this.device = device;
    device.addEventListener("gattserverdisconnected", this.lost);
    try {
      const server = await device.gatt.connect();
      if (version !== this.generation) {
        device.gatt.disconnect();
        return;
      }
      const service = await server.getPrimaryService("heart_rate");
      const measure = await service.getCharacteristic("heart_rate_measurement");
      if (version !== this.generation) return;
      this.characteristic = measure;
      measure.addEventListener("characteristicvaluechanged", this.measure);
      await measure.startNotifications();
      if (version !== this.generation) return;
      this.active = true;
      this.onChange(true, device.name || "手环已连接");
    } catch (e) {
      if (version === this.generation) this.stop("连接已结束");
      throw e;
    }
  }
  stop(label = "已停止共享") {
    this.generation++;
    this.characteristic?.removeEventListener(
      "characteristicvaluechanged",
      this.measure,
    );
    this.device?.removeEventListener("gattserverdisconnected", this.lost);
    if (this.device?.gatt.connected) this.device.gatt.disconnect();
    this.device = this.characteristic = null;
    this.active = false;
    this.onChange(false, label);
  }
}
