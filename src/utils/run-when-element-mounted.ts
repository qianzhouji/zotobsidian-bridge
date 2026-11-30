export function runWhenElementMounted(
  window: Window,
  elementID: string,
  callback: () => void,
): void {
  const document = window.document;
  const runIfMounted = () => {
    if (!document.getElementById(elementID)) return false;
    observer.disconnect();
    callback();
    return true;
  };

  if (document.getElementById(elementID)) {
    callback();
    return;
  }

  const observer = new window.MutationObserver(() => {
    runIfMounted();
  });
  observer.observe(document.documentElement ?? document, {
    childList: true,
    subtree: true,
  });
  runIfMounted();
}
