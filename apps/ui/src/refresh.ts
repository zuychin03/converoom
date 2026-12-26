// One load at a time; requests made while a load runs are served by exactly one trailing load, and get its answer.
export function coalesce<T>(load: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined, again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        let answer: T;
        do {
          again = false;
          answer = await load();
        } while (again);
        return answer;
      } finally {
        running = undefined;
      }
    })();
    return running;
  };
}
// A command is over once the page shows what it did. Until then its button works and its form keeps still, also while Converoom
// does not answer. `refresh` says whether the page is up to date.
export async function shown(refresh: () => Promise<boolean>, wait = 2000) {
  while (!(await refresh())) await new Promise((resolve) => setTimeout(resolve, wait));
}
