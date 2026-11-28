// Returns a function that runs async tasks one at a time, in call order. A task
// starts after the previous task finishes, also if the previous task fails.
export function serialQueue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = last.then(task);
    last = result.catch(() => undefined);
    return result;
  };
}
