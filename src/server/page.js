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
    enterKeyHint: element.enterKeyHint || (element.type === "search" ? "search" : ""),
  });

  addEventListener("focusin", (event) => {
    if (event.isTrusted && editable(origin(event))) report({ type: "focus", field: describe(origin(event)) });
  }, true);
  addEventListener("focusout", (event) => {
    if (editable(origin(event)) && !editable(event.relatedTarget)) report({ type: "focus", field: null });
  }, true);
  // Tapping a field that already has focus brings back a dismissed keyboard.
  addEventListener("click", (event) => {
    const element = origin(event);
    if (event.isTrusted && editable(element) && element.matches(":focus")) report({ type: "focus", field: describe(element) });
  }, true);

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

  // Bubble phase on purpose: a site with its own menu cancels the event first, and keeps it.
  addEventListener("contextmenu", (event) => {
    if (!event.isTrusted || event.defaultPrevented) return;
    event.preventDefault();
    const path = event.composedPath().filter((node) => node instanceof Element);
    const target = {
      link: path.find((node) => node instanceof HTMLAnchorElement && node.href)?.href ?? "",
      image: path[0] instanceof HTMLImageElement ? path[0].currentSrc : "",
      selection: String(getSelection()).slice(0, 10_000),
    };
    if (target.link || target.image || target.selection) report({ type: "context", target });
  });
})();
