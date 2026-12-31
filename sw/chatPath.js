export function isChatPath({ url }) {
  return /^\/chat(?:-native)?(?:\/|$)/i.test(url.pathname);
}
