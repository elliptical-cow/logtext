/**
 * Pure back/forward stack transitions shared by the editor and right pane.
 *
 * Owners call `commit` only after navigation succeeds; this helper never assumes
 * that a requested page actually opened.
 */

export type NavigationAvailability = {
  canGoBack: boolean;
  canGoForward: boolean;
};

export type PathMapping = (path: string) => string | null;

export function createNavigationHistory() {
  let backStack: string[] = [];
  let forwardStack: string[] = [];

  function availability(): NavigationAvailability {
    return {
      canGoBack: backStack.length > 0,
      canGoForward: forwardStack.length > 0,
    };
  }

  return {
    availability,
    mapPaths(mapPath: PathMapping) {
      backStack = backStack.map(mapPath).filter((path) => path !== null);
      forwardStack = forwardStack.map(mapPath).filter((path) => path !== null);
      return availability();
    },
    clear() {
      backStack = [];
      forwardStack = [];
    },
    record(previousPath: string | null, nextPath: string) {
      if (!previousPath || previousPath === nextPath) {
        return availability();
      }

      backStack = [...backStack, previousPath];
      forwardStack = [];
      return availability();
    },
    async goBack(
      currentPath: string | null,
      navigate: (targetPath: string) => Promise<boolean>,
    ) {
      const targetPath = backStack.at(-1);
      if (!targetPath || !(await navigate(targetPath))) {
        return false;
      }

      backStack = backStack.slice(0, -1);
      if (currentPath) forwardStack = [...forwardStack, currentPath];
      return true;
    },
    async goForward(
      currentPath: string | null,
      navigate: (targetPath: string) => Promise<boolean>,
    ) {
      const targetPath = forwardStack.at(-1);
      if (!targetPath || !(await navigate(targetPath))) {
        return false;
      }

      forwardStack = forwardStack.slice(0, -1);
      if (currentPath) backStack = [...backStack, currentPath];
      return true;
    },
  };
}
