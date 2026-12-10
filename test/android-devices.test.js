// Choosing an Android device when several are attached (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const { chooseDevice, parseAdbDevices, pickEmulatorPort } = require("../src/kotlin-crawler");

const LISTING = `List of devices attached
* daemon started successfully *
emulator-5554\tdevice
R58M12ABCDE\tunauthorized
emulator-5556\toffline
0A1B2C3D\tdevice

`;

test("adb devices output: every entry, whatever its state", () => {
  assert.deepEqual(parseAdbDevices(LISTING), [
    { serial: "emulator-5554", state: "device" },
    { serial: "R58M12ABCDE", state: "unauthorized" },
    { serial: "emulator-5556", state: "offline" },
    { serial: "0A1B2C3D", state: "device" },
  ]);
  assert.deepEqual(parseAdbDevices("List of devices attached\n\n"), []);
});

test("choosing a device: ANDROID_SERIAL, several devices, none ready", () => {
  const attached = parseAdbDevices(LISTING);

  assert.deepEqual(chooseDevice(attached, "0A1B2C3D"), { serial: "0A1B2C3D" });
  assert.match(chooseDevice(attached, "R58M12ABCDE").error, /attached but unauthorized.*USB debugging/);
  assert.match(chooseDevice(attached, "emulator-5556").error, /attached but offline/);
  assert.match(chooseDevice(attached, "nope").error, /not found among attached devices: emulator-5554 \(device\)/);
  assert.match(chooseDevice([], "nope").error, /no devices are attached/);

  const several = chooseDevice(attached, undefined);
  assert.equal(several.serial, "emulator-5554");
  assert.match(several.note, /2 devices attached .*Set ANDROID_SERIAL/);

  assert.deepEqual(chooseDevice([{ serial: "emulator-5554", state: "device" }], undefined), { serial: "emulator-5554" });
  // Only unusable devices attached: boot an emulator.
  assert.deepEqual(chooseDevice([{ serial: "R58M12ABCDE", state: "unauthorized" }], undefined), {});
});

test("a new emulator gets a console port no attached emulator uses", () => {
  assert.equal(pickEmulatorPort([]), 5554);
  assert.equal(pickEmulatorPort(parseAdbDevices(LISTING)), 5558); // 5554 and 5556 taken, even offline
  assert.equal(pickEmulatorPort([{ serial: "0A1B2C3D", state: "device" }]), 5554);
});
