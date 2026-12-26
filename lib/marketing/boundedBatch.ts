export async function processBatch<T>(items: T[], work: (item: T) => Promise<unknown>, deadlineMs = Infinity, now = Date.now): Promise<number> {
  let count = 0
  for (const item of items) {
    if (now() >= deadlineMs) break
    await work(item)
    count++
  }
  return count
}
