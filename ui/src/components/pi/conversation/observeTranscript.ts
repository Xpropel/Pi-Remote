type Watcher = (visible: boolean) => void
type Group = { observer: IntersectionObserver; watchers: Map<Element, Watcher> }
const groups = new WeakMap<HTMLElement, Group>()

// One observer per transcript. Keep the complete text in the DOM so browser
// find, selection and screen readers can reach it before rich rendering.
export function observeTranscript(root: HTMLElement, target: HTMLElement, watch: Watcher) {
  let group = groups.get(root)
  if (!group) {
    const watchers = new Map<Element, Watcher>()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting)
    }, { root, rootMargin: "125% 0px" })
    group = { observer, watchers }
    groups.set(root, group)
  }
  const { observer, watchers } = group
  watchers.set(target, watch)
  observer.observe(target)
  return () => {
    watchers.delete(target)
    observer.unobserve(target)
    if (!watchers.size) {
      observer.disconnect()
      groups.delete(root)
    }
  }
}
