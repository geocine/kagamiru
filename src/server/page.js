// Runs in every frame, in an isolated world: pages can neither see it nor call it.
// Reports what Chrome would otherwise draw as native UI on the PC, where the phone cannot see it.
(() => {
  const report = (message) => globalThis.kagamiruReport(JSON.stringify(message));
  const PICKERS = new Set(["date", "time", "datetime-local", "month", "week", "color"]);
  const NOT_TEXT = new Set([...PICKERS, "button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "hidden"]);
  const pickers = new Map();
  let nextId = Math.floor(Math.random() * 1e9);

  // The first element of the path, so fields inside open shadow roots are found too.
  const origin = (event) => event.composedPath()[0];
  const editable = (element) =>
    element instanceof HTMLElement &&
    (element.isContentEditable ||
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && !NOT_TEXT.has(element.type))) &&
    !element.readOnly &&
    !element.disabled;

  const describe = (element) => ({
    kind: element.type === "password" ? "password" : "text",
    inputMode: element.inputMode || { email: "email", tel: "tel", url: "url", number: "decimal", search: "search" }[element.type] || "text",
    multiline: !(element instanceof HTMLInputElement),
    enterKeyHint: element.enterKeyHint || (element.type === "search" ? "search" : ""),
  });

  let lastField = null;
  addEventListener("focusin", (event) => {
    if (!event.isTrusted || !editable(origin(event))) return;
    lastField = origin(event);
    report({ type: "focus", field: describe(lastField) });
  }, true);
  addEventListener("focusout", (event) => {
    if (editable(origin(event)) && !editable(event.relatedTarget)) report({ type: "focus", field: null });
  }, true);
  // Tapping a field that already has focus brings back a dismissed keyboard.
  addEventListener("click", (event) => {
    const element = origin(event);
    if (event.isTrusted && editable(element) && element.matches(":focus")) report({ type: "focus", field: describe(element) });
  }, true);

  /** For text still being written on the phone when a tap elsewhere took the focus away. */
  globalThis.kagamiruRefocus = () => {
    if (lastField?.isConnected && document.activeElement === document.body) lastField.focus({ preventScroll: true });
  };

  const pickerFor = (element) => {
    if (element instanceof HTMLOptionElement) element = element.closest("select");
    if (element instanceof HTMLSelectElement && !element.disabled) return element;
    return element instanceof HTMLInputElement && PICKERS.has(element.type) && !element.disabled && !element.readOnly ? element : null;
  };
  addEventListener("mousedown", (event) => {
    if (event.isTrusted && pickerFor(origin(event))) event.preventDefault();
  }, true);
  addEventListener("click", (event) => {
    const element = event.isTrusted && pickerFor(origin(event));
    if (!element) return;
    event.preventDefault();
    const id = nextId++;
    pickers.clear();
    pickers.set(id, element);
    const isSelect = element instanceof HTMLSelectElement;
    report({
      type: "picker",
      picker: {
        id,
        kind: isSelect ? "select" : element.type,
        value: element.value,
        multiple: isSelect && element.multiple,
        options: isSelect
          ? [...element.options].map((option) => ({
              label: option.label,
              group: option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : "",
              selected: option.selected,
              disabled: option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
            }))
          : [],
      },
    });
  }, true);

  globalThis.kagamiruPick = (id, value, indexes) => {
    const element = pickers.get(id);
    if (!element) return;
    pickers.delete(id);
    if (element instanceof HTMLSelectElement) {
      [...element.options].forEach((option, index) => (option.selected = indexes.includes(index)));
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };

  // Chrome's own control, for someone at the PC while no phone is connected.
  globalThis.kagamiruOpen = (id) => pickers.get(id)?.showPicker();

  const selected = (element) =>
    (element instanceof HTMLInputElement && element.type !== "password") || element instanceof HTMLTextAreaElement
      ? element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0)
      : String(getSelection());
  const copied = (text) => text && text.length <= 1_000_000 && report({ type: "copy", text });
  for (const type of ["copy", "cut"]) {
    let text = null;
    addEventListener(type, (event) => {
      if (!event.isTrusted) return;
      text = selected(origin(event));
      // Once the page has had its say, which may keep the event from getting back here.
      setTimeout(() => (copied(text), (text = null)));
    }, true);
    addEventListener(type, (event) => {
      if (event.isTrusted && event.defaultPrevented) text = event.clipboardData.getData("text/plain");
    });
  }
  // From the script in the page's own world, which sees navigator.clipboard being used.
  addEventListener("__COPIED__", (event) => typeof event.detail === "string" && copied(event.detail));

  /** As if pasted here, for editors that handle that themselves. False if the text is still to be typed. */
  globalThis.kagamiruPaste = (text) => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    if (!element) return false;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    return !element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true }));
  };

  // Bubble phase on purpose: a site with its own menu cancels the event first, and keeps it.
  addEventListener("contextmenu", (event) => {
    if (!event.isTrusted || event.defaultPrevented) return;
    event.preventDefault();
    const path = event.composedPath().filter((node) => node instanceof Element);
    const [element] = path;
    const field = editable(element);
    const link = path.find((node) => node instanceof HTMLAnchorElement && node.href);
    const isImage = element instanceof HTMLImageElement;
    // There are no handles to select with, so it is the whole paragraph.
    if (!field && !link && !isImage && [...element.childNodes].some((node) => node instanceof Text && node.data.trim()))
      getSelection().selectAllChildren(path.find((node) => getComputedStyle(node).display !== "inline") ?? element);
    const target = {
      link: link?.href ?? "",
      image: isImage ? element.currentSrc : "",
      selection: ((link ? link.innerText : selected(element)) || (field && element.type !== "password" && (element.value ?? element.innerText)) || "").slice(0, 100_000),
      editable: field,
    };
    if (field && !element.matches(":focus, :focus *")) element.focus();
    if (target.link || target.image || target.selection || target.editable) report({ type: "context", target });
  });
})();
