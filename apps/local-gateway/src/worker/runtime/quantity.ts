/** 把 Kubernetes 资源数量（如 10Gi、500Mi）换算为字节；非法/为零返回 undefined。 */
export function parseKubernetesQuantity(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/u.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? "";
  const multiplier = unit === "Ki" ? 1024
    : unit === "Mi" ? 1024 ** 2
      : unit === "Gi" ? 1024 ** 3
        : unit === "Ti" ? 1024 ** 4
          : unit === "K" ? 1000
            : unit === "M" ? 1000 ** 2
              : unit === "G" ? 1000 ** 3
                : unit === "T" ? 1000 ** 4
                  : 1;
  const result = Math.round(amount * multiplier);
  return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}
