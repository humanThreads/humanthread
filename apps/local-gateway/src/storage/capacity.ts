/** 人类可读容量输入：20G、20GiB、500M、1024 字节都接受，统一换算为字节。 */
export function parseCapacityInput(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) throw capacityError();
    return value;
  }
  if (typeof value !== "string") throw capacityError();
  const text = value.trim();
  if (!text) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(B|K|KB|KiB|M|MB|MiB|G|GB|GiB|T|TB|TiB)?$/iu.exec(text);
  if (!match) throw capacityError();
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) throw capacityError();
  const unit = (match[2] ?? "B").toUpperCase();
  const multiplier = unit === "B" ? 1
    : unit === "K" || unit === "KIB" ? 1024
      : unit === "KB" ? 1000
        : unit === "M" || unit === "MIB" ? 1024 ** 2
          : unit === "MB" ? 1000 ** 2
            : unit === "G" || unit === "GIB" ? 1024 ** 3
              : unit === "GB" ? 1000 ** 3
                : unit === "T" || unit === "TIB" ? 1024 ** 4
                  : 1000 ** 4;
  const bytes = Math.round(amount * multiplier);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw capacityError();
  return bytes;
}

function capacityError(): Error {
  return Object.assign(new Error("容量格式不合法，示例：20G、500M、20GiB 或直接写字节数"), {
    code: "invalid_mount_capacity",
  });
}
