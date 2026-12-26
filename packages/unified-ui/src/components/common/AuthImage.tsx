import React, { useEffect, useState } from "react";
import { needsAuthenticatedImageFetch, safeImageUrl } from "@/lib/url-safety";
import { useOptionalApp } from "@/state/store";

export interface AuthImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src?: string;
}

export function AuthImage({ src = "", alt = "", className = "", ...rest }: AuthImageProps) {
  const app = useOptionalApp();
  const api = app?.api;
  const apiOrigin = api?.getOrigin();
  const resolvedSrc = safeImageUrl(src, apiOrigin);
  const isCrossOrigin = Boolean(
    app &&
      (app.isAndroidShell ||
        (typeof window !== "undefined" && Boolean(apiOrigin) && apiOrigin !== window.location.origin))
  );
  const requiresAuth = Boolean(
    api && resolvedSrc && needsAuthenticatedImageFetch(resolvedSrc, apiOrigin, isCrossOrigin)
  );

  const [blobUrl, setBlobUrl] = useState<string>("");
  const [failed, setFailed] = useState<boolean>(false);

  useEffect(() => {
    setFailed(false);
    setBlobUrl("");
    if (!requiresAuth || !api || !resolvedSrc) {
      return;
    }

    const ctrl = new AbortController();
    let activeObjectUrl = "";

    void window
      .fetch(resolvedSrc, {
        method: "GET",
        headers: api.buildHeaders(),
        credentials: isCrossOrigin ? "omit" : "include",
        redirect: "error",
        signal: ctrl.signal,
      })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        const blob = await res.blob();
        if (ctrl.signal.aborted) return;
        activeObjectUrl = URL.createObjectURL(blob);
        setBlobUrl(activeObjectUrl);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setFailed(true);
      });

    return () => {
      ctrl.abort();
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
      }
    };
  }, [api, isCrossOrigin, requiresAuth, resolvedSrc]);

  if (!resolvedSrc || failed) return null;
  if (requiresAuth) {
    if (!blobUrl) {
      return (
        <span
          aria-hidden="true"
          className={`inline-block animate-pulse rounded bg-muted/60 ${className}`}
          style={rest.style}
        />
      );
    }
    return <img src={blobUrl} alt={alt} className={className} {...rest} />;
  }

  return <img src={resolvedSrc} alt={alt} className={className} {...rest} />;
}
