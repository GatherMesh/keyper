#pragma once
// TTLock BLE protocol constants — subset of src/ttlock-core/protocol/constants.ts
// needed for admin passcode management.
#include <cstdint>

namespace ttlock {

// GATT (16-bit aliases within the standard base UUID).
constexpr uint16_t SERVICE_UUID_SHORT = 0x1910;
constexpr uint16_t WRITE_UUID_SHORT = 0xfff2;   // write-without-response
constexpr uint16_t NOTIFY_UUID_SHORT = 0xfff4;  // notify

// Frame.
constexpr uint8_t HEADER0 = 0x7f;
constexpr uint8_t HEADER1 = 0x5a;
constexpr uint8_t APP_COMMAND = 0xaa;  // "data is AES-CBC encrypted"

// Command opcodes (Command.java).
namespace Cmd {
constexpr uint8_t SEARCH_DEVICE_FEATURE = 1;      // 0x01 (feature bitmask; init)
constexpr uint8_t MANAGE_KEYBOARD_PASSWORD = 3;   // 0x03
constexpr uint8_t GET_VALID_KEYBOARD_PASSWORD = 4;  // 0x04 (single-code validity check — NOT the list)
constexpr uint8_t PWD_LIST = 7;                   // 0x07 (COMM_PWD_LIST: paginated passcode list)
constexpr uint8_t GET_OPERATE_LOG = 37;           // 0x25 (paginated operation/access records)
constexpr uint8_t IC_MANAGE = 5;                  // 0x05
constexpr uint8_t GET_AES_KEY = 25;               // 0x19 (init: exchange per-lock key)
constexpr uint8_t CHECK_RANDOM = 48;              // 0x30
constexpr uint8_t TIME_CALIBRATE = 67;            // 0x43 (set the lock's clock)
constexpr uint8_t CHECK_ADMIN = 65;               // 0x41
constexpr uint8_t UNLOCK = 71;                    // 0x47 (control path: open the door)
constexpr uint8_t CHECK_USER_TIME = 85;           // 0x55 (control path: returns psFromLock)
constexpr uint8_t ADD_ADMIN = 86;                 // 0x56 (init: set adminPs + unlockKey)
constexpr uint8_t OPERATE_FINISHED = 87;          // 0x57 (init: commit, or admin rolls back)
constexpr uint8_t AUTO_LOCK_MANAGE = 54;          // 0x36 (auto-lock time; 0 disables)
constexpr uint8_t AUDIO_MANAGE = 98;              // 0x62 (lock sound / volume)
constexpr uint8_t CONFIGURE_PASSAGE_MODE = 102;   // 0x66 (keep-unlocked schedule)
constexpr uint8_t SWITCH = 104;                   // 0x68 (feature-switch bitmask: privacy, reset, …)
constexpr uint8_t CYCLIC = 112;                   // 0x70 (COMM_LOOP_CMD: per-credential weekly windows)
constexpr uint8_t LAMP = 103;                     // 0x67 (keypad backlight on-duration)
constexpr uint8_t SENSITIVITY_MANAGE = 0x80;      // (touch-keypad sensitivity; feature bit 52)
constexpr uint8_t PARAMETER_MANAGE = 0x91;        // (generic parameter bus, see Param below)
}  // namespace Cmd

// The generic get/set verbs shared by LAMP, SENSITIVITY_MANAGE and
// PARAMETER_MANAGE — all three frame as [op][payload…] (CommandUtil_V3).
namespace Operate {
constexpr uint8_t QUERY = 1;
constexpr uint8_t MODIFY = 2;
}  // namespace Operate

// PARAMETER_MANAGE (0x91) parameter ids. The frame is
//   set: [op=2][id 2 BE][value…]   get: [op=1][id 2 BE]
// (CommandUtil_V3.setAdvertisingInterval / getUnauthorizedAttemptAlarm).
namespace Param {
constexpr uint16_t UNAUTHORIZED_ATTEMPT_ALARM = 3;
constexpr uint16_t ADVERTISING_INTERVAL = 4;  // one byte, = seconds x 10
constexpr uint16_t DISABLE_ITEC_RECORD = 6;
}  // namespace Param

// SWITCH (0x68) feature bits — entity/TTLockConfigType.java. The frame carries a
// CHANGE MASK and a VALUE word, both over these bits: only bits set in the mask
// are touched, and their new state is read from the same bit in the value word.
namespace ConfigBit {
constexpr uint32_t TAMPER_ALERT = 1;
constexpr uint32_t RESET_BUTTON = 2;
constexpr uint32_t PRIVACY_LOCK = 4;
constexpr uint32_t LOCK_AND_UNLOCK_SWITCH = 16;
constexpr uint32_t PASSAGE_MODE_AUTO_UNLOCK = 32;
constexpr uint32_t WIFI_LOCK_POWER_SAVING = 128;
constexpr uint32_t DOUBLE_CHECK = 256;
constexpr uint32_t LATCH_BOLT_CONTROL = 512;
constexpr uint32_t LOW_BATTERY_UNLOCK = 2048;
constexpr uint32_t FORCED_OPENING_DOOR_ALARM = 16384;
constexpr uint32_t M1_CARD = 32768;
}  // namespace ConfigBit

// AUTO_LOCK_MANAGE sub-operations (constant/AutoLockOperate.java).
namespace AutoLockOperate {
constexpr uint8_t SEARCH = 1;  // read current auto-lock time
constexpr uint8_t MODIFY = 2;  // set auto-lock time (seconds; 0 disables)
}  // namespace AutoLockOperate

// CONFIGURE_PASSAGE_MODE sub-operations (constant/PassageModeOperate.java).
namespace PassageModeOperate {
constexpr uint8_t QUERY = 1;
constexpr uint8_t ADD = 2;
constexpr uint8_t DELETE = 3;
constexpr uint8_t CLEAR = 4;
}  // namespace PassageModeOperate

// Passage-mode repeat type (entity/PassageModeType.java).
namespace PassageModeType {
constexpr uint8_t WEEKLY = 1;
constexpr uint8_t MONTHLY = 2;
}  // namespace PassageModeType

// All seven weekdays set in OUR spec bitmask (bit 0 = Mon … bit 6 = Sun). The lock
// never sees this: the gateway sends one ADD per set bit (passageDays).
constexpr uint8_t PASSAGE_ALL_WEEK = 0x7f;

// The `month` byte of a weekly passage record: 0. The SDK copies
// PassageModeConfig.month here verbatim (CommandUtil_V3.configurePassageMode
// values[3] = opValue) and the official demo never sets it for weekly windows
// (ttlock/Android_SDK_Demo PassageModeActivity — "monthly: effective value 1–12",
// weekly leaves it at the default 0). We briefly sent 1: the lock ACKed it, held
// the record, and never opened — 1 reads as January. Both wrong values get a
// SUCCESS ACK, so only a door that stays open proves this byte.
constexpr uint8_t PASSAGE_MONTH_WEEKLY = 0;

// IC_MANAGE sub-operations (constant/ICOperate.java).
namespace ICOperate {
constexpr uint8_t SEARCH = 1;  // list cards (paginated by 2-byte sequence)
constexpr uint8_t ADD = 2;     // enter swipe-add mode, or add a known card number
constexpr uint8_t DELETE = 3;
constexpr uint8_t CLEAR = 4;
constexpr uint8_t MODIFY = 5;  // change a card's validity window
}  // namespace ICOperate

// CYCLIC (COMM_LOOP_CMD) sub-operations and credential kinds
// (CommandUtil_V3.addIcCyclicDate / clearICCyclicPeriod, decompiled SDK).
namespace CyclicOperate {
constexpr uint8_t ADD = 2;
constexpr uint8_t CLEAR = 4;
}  // namespace CyclicOperate
namespace CyclicUserType {
constexpr uint8_t FINGERPRINT = 1;
constexpr uint8_t IC = 2;
}  // namespace CyclicUserType

// IC enrollment status (status byte at decrypted-data offset 4).
namespace ICStatus {
constexpr uint8_t ADD_SUCCESS = 1;
constexpr uint8_t ENTER_ADD_MODE = 2;
}  // namespace ICStatus

// MANAGE_KEYBOARD_PASSWORD sub-enums.
namespace KeyboardPwdType {
constexpr uint8_t PERMANENT = 1;
constexpr uint8_t COUNT = 2;
constexpr uint8_t PERIOD = 3;
constexpr uint8_t CYCLIC = 4;
}  // namespace KeyboardPwdType

namespace PwdOperateType {
constexpr uint8_t CLEAR = 1;
constexpr uint8_t ADD = 2;
constexpr uint8_t REMOVE_ONE = 3;
}  // namespace PwdOperateType

// Response status (CommandResponse.java).
namespace Resp {
constexpr uint8_t SUCCESS = 0x01;
constexpr uint8_t FAILED = 0x00;
}  // namespace Resp

}  // namespace ttlock
