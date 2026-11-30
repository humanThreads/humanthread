"use client";

import Link from "next/link";
import { useState, type ComponentProps } from "react";

type WorkbenchNavigationLinkProps = Omit<ComponentProps<typeof Link>, "prefetch"> & {
  active?: boolean;
};

export function WorkbenchNavigationLink({
  active = false,
  onMouseEnter,
  onFocus,
  onTouchStart,
  ...props
}: WorkbenchNavigationLinkProps) {
  const [hasIntent, setHasIntent] = useState(false);

  function enablePrefetch() {
    if (!active) setHasIntent(true);
  }

  return (
    <Link
      {...props}
      // Dynamic menu routes need full prefetch; auto stops at loading boundaries.
      prefetch={!active && hasIntent}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        enablePrefetch();
      }}
      onFocus={(event) => {
        onFocus?.(event);
        enablePrefetch();
      }}
      onTouchStart={(event) => {
        onTouchStart?.(event);
        enablePrefetch();
      }}
    />
  );
}
