/** Turns address bar text into a web URL, or a search. Only http(s): a phone must not open file:// or chrome://. */
export function resolveAddress(input: string): string {
  const text = input.trim();
  if (/^https?:\/\//i.test(text) && URL.canParse(text)) return new URL(text).href;
  const looksLikeHost = /^(localhost|\d{1,3}(\.\d{1,3}){3}|[^\s/?#:]+\.[a-z][a-z0-9-]+)(:\d+)?([/?#]\S*)?$/i.test(text);
  if (looksLikeHost) {
    const isLocal = /^(localhost|\d{1,3}(\.\d{1,3}){3})([:/?#]|$)/i.test(text);
    const url = `${isLocal ? "http" : "https"}://${text}`;
    if (URL.canParse(url)) return new URL(url).href;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}
