import { useRef, useCallback } from "react";
import { router } from "expo-router";
import { createNavigationThrottle } from "@/services/navigationThrottle";

const navigationThrottle = createNavigationThrottle();

export function useNavigationGuard() {
  const navigate = useCallback(
    (href: string | object, options?: { replace?: boolean }) => {
      const key = typeof href === "string" ? href : JSON.stringify(href);
      if (!navigationThrottle.allow(key)) return false;
      if (options?.replace) {
        router.replace(href as never);
      } else {
        router.push(href as never);
      }
      return true;
    },
    []
  );

  const push = useCallback(
    (href: string | object) => navigate(href, { replace: false }),
    [navigate]
  );

  const replace = useCallback(
    (href: string | object) => navigate(href, { replace: true }),
    [navigate]
  );

  return { push, replace, navigate };
}

export function useScreenGuard(screenName: string) {
  const isMountedRef = useRef(false);

  return useCallback(() => {
    if (isMountedRef.current) {
      return false;
    }
    isMountedRef.current = true;
    return true;
  }, [screenName]);
}