export function coalesce(task: () => unknown, delay: number): () => void {
  let isWaiting = false;
  return () => {
    if (isWaiting) return;
    isWaiting = true;
    setTimeout(() => {
      isWaiting = false;
      return task();
    }, delay);
  };
}
