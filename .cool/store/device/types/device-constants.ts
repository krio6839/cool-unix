/**
 * 设备层常量。
 *
 * 单独一个文件、不和其它类型混放：测试加载器只做类型剥离，
 * 碰到 enum 会直接报 `TypeScript enum is not supported in strip-only mode`。
 */

/** 新设备名匹配：BOOM-XXXX 前缀（来自状态说明.txt 1.4.1）。 */
export const TARGET_DEVICE_NAME_PREFIX = "BOOM-";

export const KEY_BOUND_DEVICE_ID = "bound_device_id";
export const KEY_BOUND_DEVICE_NAME = "bound_device_name";
export const KEY_DEVICE_FIRMWARE = "device_firmware_version";
export const KEY_DEVICE_NUMBER = "device_number";
