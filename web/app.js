import { bind, msg, setLanguage, systemLanguage } from "./i18n.js";
import { choiceControl, closeChoices, icon } from "./controls.js";

const $ = (id) => document.getElementById(id);
const content = $("content");
const dialog = $("confirm-dialog");
const search = $("search");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const dark = matchMedia("(prefers-color-scheme: dark)");
const token = readToken();
let state;
let page = "providers";
let selected;
let editModel;
let addProvider = false;
let busy = false;
let noticeTimer;
let display = { language: "system", appearance: "system" };
let pageMotion;
let modelReturn;
const languageChoice = choiceControl("system", [["system", msg("System language")], ["zh", "简体中文"], ["en", "English"]], {
  label: msg("Language"), glyph: () => "language",
});
const appearanceChoice = choiceControl("system", [["system", msg("System appearance")], ["light", msg("Light")], ["dark", msg("Dark")]], {
  label: msg("Appearance"), glyph: (value) => value,
});
$("preferences").append(languageChoice.element, appearanceChoice.element);

function applyTheme() {
  document.documentElement.dataset.theme = display.appearance === "system" ? (dark.matches ? "dark" : "light") : display.appearance;
}

function applyDisplay() {
  const language = display.language === "system" ? systemLanguage(navigator.languages ?? [navigator.language]) : display.language;
  setLanguage(language);
  applyTheme();
  languageChoice.set(display.language);
  appearanceChoice.set(display.appearance);
}

async function saveDisplay(event) {
  const trigger = event.currentTarget;
  const controls = [languageChoice.element, appearanceChoice.element];
  const next = { language: languageChoice.value, appearance: appearanceChoice.value };
  for (const control of controls) control.disabled = true;
  try {
    display = await request("preferences", next);
  } catch (error) {
    notify(error.message, true);
  } finally {
    applyDisplay();
    for (const control of controls) control.disabled = false;
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
  }
}

for (const [data, attribute] of [["text", undefined], ["label", "aria-label"], ["placeholder", "placeholder"]]) {
  for (const element of document.querySelectorAll(`[data-${data}]`)) bind(element, msg(element.dataset[data]), attribute);
}
applyDisplay();
window.addEventListener("languagechange", () => { if (display.language === "system") applyDisplay(); });
dark.addEventListener("change", applyTheme);
languageChoice.element.addEventListener("change", saveDisplay);
appearanceChoice.element.addEventListener("change", saveDisplay);

function readToken() {
  const fromLink = location.hash.slice(1);
  if (fromLink) history.replaceState(null, "", location.pathname);
  try {
    if (fromLink) sessionStorage.setItem("config-session", fromLink);
    return fromLink || sessionStorage.getItem("config-session");
  } catch {
    return fromLink;
  }
}

function node(tag, className, label) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (label !== undefined) bind(result, label);
  return result;
}

function button(label, className, click) {
  const result = node("button", className, label);
  result.type = "button";
  result.addEventListener("click", click);
  return result;
}

function connection(label, status) {
  const badge = $("connection");
  badge.dataset.state = status;
  badge.replaceChildren(node("span"), node("span", "status-label", msg(label)));
}

async function request(path, data, download = false) {
  const headers = { Authorization: `Bearer ${token}` };
  const options = { headers, cache: "no-store", credentials: "omit", redirect: "error" };
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(data);
  }
  let response;
  try { response = await fetch(`/api/${path}`, options); }
  catch {
    connection("Disconnected", "error");
    throw new Error("Cannot reach the editor. Open the current link from /endpoint-custom-web.");
  }
  if (!response.ok) {
    if (response.status === 401) connection("Session ended", "error");
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || "Request failed."), { status: response.status });
  }
  if (state) connection(state.isOmp ? "OMP · Local" : "Pi · Local", "ready");
  return download ? response.blob() : response.json();
}

function notify(message, error, reload) {
  const notice = $("notice");
  clearTimeout(noticeTimer);
  notice.dataset.error = String(!!error);
  notice.replaceChildren(node("span", "", typeof message === "string" ? msg(message) : message));
  if (reload) notice.append(button(msg("Reload settings"), "", () => perform(loadAndRender)));
  notice.hidden = false;
  if (!error) noticeTimer = setTimeout(() => { notice.hidden = true; }, 4100);
}

async function perform(operation) {
  if (busy) return;
  closeChoices();
  busy = true;
  const workspace = $("workspace");
  const focused = document.activeElement;
  workspace.inert = true;
  workspace.setAttribute("aria-busy", "true");
  try { await operation(); }
  catch (error) { notify(error.message, true, error.status === 409); }
  finally {
    busy = false;
    workspace.inert = false;
    workspace.removeAttribute("aria-busy");
    if (document.activeElement === document.body) {
      if (focused instanceof HTMLElement && focused.isConnected && !focused.closest("dialog")) focused.focus();
      else content.querySelector(".view h1")?.focus({ preventScroll: true });
    }
  }
}

function confirmAction(title, detail, action, destructive = false) {
  closeChoices();
  bind($("confirm-title"), msg(title));
  bind($("confirm-text"), detail);
  bind($("confirm-action"), msg(action));
  dialog.dataset.tone = destructive ? "danger" : "normal";
  $("confirm-icon").textContent = destructive ? "!" : "?";
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

function textInput(value, attributes = {}) {
  const input = node("input");
  const { placeholder, ...props } = attributes;
  Object.assign(input, { type: "text", value: value ?? "", autocomplete: "off", ...props });
  if (placeholder !== undefined) bind(input, placeholder, "placeholder");
  return input;
}

function choiceField(label, control) {
  const wrapper = node("div", "field");
  wrapper.append(node("span", "", label), control.element);
  return wrapper;
}

function field(label, control, hint, wide = false) {
  const wrapper = node("label", wide ? "field wide" : "field");
  wrapper.append(node("span", "", label), control);
  if (hint) wrapper.append(node("span", "hint", hint));
  return wrapper;
}

function card(title, description) {
  const result = node("section", "card glass");
  if (title) result.append(node("h2", "", title));
  if (description) result.append(node("p", "hint", description));
  return result;
}

function heading(tag, title, subtitle, actions = []) {
  const wrapper = node("div", "heading");
  const text = node("div");
  const titleNode = node("h1", "", title);
  titleNode.tabIndex = -1;
  text.append(node("p", "eyebrow", tag), titleNode, node("p", "hint", subtitle));
  wrapper.append(text);
  if (actions.length) {
    const row = node("div", "actions");
    row.append(...actions);
    wrapper.append(row);
  }
  return wrapper;
}

function submitForm(form, label, submit, extra = []) {
  const row = node("div", "actions");
  const save = node("button", "primary", label);
  save.type = "submit";
  row.append(...extra, save);
  form.append(row);
  form.noValidate = true;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const invalid = [...form.elements].find((input) => input.willValidate && !input.closest("[hidden], [inert]") && !input.validity.valid);
    if (invalid) {
      const validity = invalid.validity;
      const message = validity.valueMissing ? "Fill in this required field."
        : validity.typeMismatch && invalid.type === "url" ? "Enter a valid URL."
        : validity.patternMismatch ? "Use letters, digits, dots, underscores, or hyphens, starting with a letter or digit."
        : invalid.type === "number" ? "Enter a positive whole number." : "Enter a valid value.";
      invalid.setAttribute("aria-invalid", "true");
      invalid.focus();
      notify(message, true);
      return;
    }
    void perform(submit);
  });
  form.addEventListener("input", (event) => event.target.removeAttribute("aria-invalid"));
}

function moveElements(list, before) {
  if (motion.matches || !Element.prototype.animate) return;
  for (const element of list.children) {
    const start = before.get(element.dataset.item);
    if (!start) {
      element.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 220 });
      continue;
    }
    const end = element.getBoundingClientRect();
    const offset = start.top - end.top;
    if (Math.abs(offset) > 1) element.animate([{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }], {
      duration: 240, easing: "cubic-bezier(.2,.75,.25,1)",
    });
  }
}

function renderSidebar(animate = true) {
  for (const kind of ["providers", "backups"]) {
    const nav = $(`${kind}-nav`);
    if (kind === page) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("provider-nav").hidden = page !== "providers";
  const list = $("provider-list");
  const scroll = list.scrollTop;
  const before = animate ? new Map([...list.children].map((item) => [item.dataset.item, item.getBoundingClientRect()])) : undefined;
  const query = search.value.trim().toLowerCase();
  list.replaceChildren();
  const providers = [...state.providers].sort((a, b) => a.id.localeCompare(b.id));
  for (const provider of providers) {
    if (!`${provider.id} ${provider.api ?? ""} ${provider.baseUrl ?? ""}`.toLowerCase().includes(query)) continue;
    const item = button(provider.id, "provider-item", () => navigate("providers", provider.id));
    item.dataset.item = provider.id;
    if (!addProvider && selected === provider.id) item.setAttribute("aria-current", "true");
    const count = provider.models.length;
    item.append(node("small", "", msg(count === 1 ? "{count} model" : "{count} models", { count })));
    list.append(item);
  }
  if (!list.children.length) list.append(node("p", "hint", msg(query ? "No matching providers." : "No providers yet.")));
  list.scrollTop = scroll;
  if (before) moveElements(list, before);
}

function navigate(next, provider = selected, model, adding = false) {
  closeChoices();
  if (next === page && (next === "backups" || (provider === selected && model === editModel && adding === addProvider))) {
    pageMotion?.cancel();
    return;
  }
  const openingModel = page === "providers" && !addProvider && editModel === undefined && next === page && provider === selected && model !== undefined;
  const restoring = next === "providers" && !adding && model === undefined && editModel !== undefined && modelReturn?.provider === provider;
  const previous = openingModel ? { provider, model, scroll: window.scrollY } : restoring ? modelReturn : undefined;
  changePage(() => {
    page = next;
    selected = provider;
    editModel = model;
    addProvider = adding;
    modelReturn = openingModel ? previous : undefined;
    render();
    if (restoring) {
      const rows = [...content.querySelectorAll("[data-model-id]")];
      const target = previous.model === null ? content.querySelector("[data-model-add]") : rows.find((row) => row.dataset.modelId === previous.model);
      window.scrollTo({ top: previous.scroll, behavior: "instant" });
      (target ?? content.querySelector(".view h1"))?.focus({ preventScroll: true });
    } else {
      const top = content.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight * .6) content.scrollIntoView({ block: "start", behavior: "instant" });
      content.querySelector(".view h1")?.focus({ preventScroll: true });
    }
  });
}

async function loadAndRender() {
  state = await request("state");
  if (!state.providers.some((provider) => provider.id === selected)) {
    selected = state.providers[0]?.id;
    editModel = undefined;
  }
  render();
  connection(state.isOmp ? "OMP · Local" : "Pi · Local", "ready");
}

async function update(data, message, after) {
  await request("update", { ...data, revision: state.revision });
  after?.();
  notify(message);
  await loadAndRender();
}

function apiOptions(value, emptyLabel) {
  const entries = [["", emptyLabel], ...state.apis.map((name) => [name, name])];
  if (value && !state.apis.includes(value)) entries.push([value, msg("{protocol} (current)", { protocol: value })]);
  return entries;
}

function changed(body, key, value, initial) {
  if (value !== initial) body[key] = value;
}

function providerForm(provider) {
  const adding = !provider;
  const section = card(adding ? undefined : msg("Provider defaults"), adding ? undefined : msg("Models inherit the protocol and URL unless they have their own override."));
  if (adding) section.append(heading(msg("PROVIDERS / NEW"), msg("Add a provider"), msg("Set an endpoint and add the first model by ID.")));
  const form = node("form");
  const grid = node("div", "grid");
  const id = textInput("", { placeholder: "my-provider", required: true, maxLength: 120, pattern: "[a-zA-Z0-9][a-zA-Z0-9_.\\-]*" });
  const first = textInput("", { placeholder: msg("model-id or group/my-route"), required: true, maxLength: 2048 });
  const api = choiceControl(provider?.api, apiOptions(provider?.api, msg("Select a protocol")), { label: msg("API protocol") });
  const url = textInput(provider?.baseUrl, { type: "url", placeholder: "https://api.example.com/v1", required: adding, maxLength: 2048 });
  const secret = textInput("", { type: "password", autocomplete: "new-password", maxLength: 8192 });
  const clearKey = textInput("", { type: "checkbox" });
  if (adding) grid.append(field(msg("Provider ID"), id), field(msg("First model ID"), first));
  grid.append(choiceField(msg("API protocol"), api), field(msg("Base URL"), url));
  grid.append(field(msg("API key"), secret, provider?.hasKey ? msg("A key is set. Leave blank to keep it.") : msg("Optional. Leave blank for a keyless endpoint.")));
  if (provider?.hasKey) grid.append(field(msg("Clear the saved API key"), clearKey));
  form.append(grid);
  submitForm(form, adding ? msg("Add provider") : msg("Save provider"), async () => {
    const providerId = adding ? id.value.trim() : provider.id;
    const data = { action: adding ? "add-provider" : "save-provider", provider: providerId };
    if (adding) {
      if (!api.value) {
        api.element.setAttribute("aria-invalid", "true");
        throw new Error("Select a supported API protocol.");
      }
      data.model = first.value.trim();
      if (state.builtins.includes(providerId)) {
        if (!(await confirmAction("Override a built-in provider?", msg("Adding {id} can override a built-in provider.", { id: providerId }), "Override"))) return;
        data.overrideBuiltin = true;
      }
    }
    changed(data, "api", api.value, provider?.api ?? "");
    changed(data, "baseUrl", url.value.trim(), provider?.baseUrl ?? "");
    if (clearKey.checked && secret.value) throw new Error("Enter a replacement key or select Clear, not both.");
    if (clearKey.checked || secret.value) data.apiKey = clearKey.checked ? "" : secret.value;
    if (!adding && Object.keys(data).length === 2) { notify("No provider changes to save."); return; }
    await update(data, adding ? "Provider added." : "Provider saved.", () => {
      selected = providerId;
      addProvider = false;
    });
  }, adding ? [button(msg("Cancel"), "", () => navigate("providers"))] : []);
  section.append(form);
  return section;
}

function providerPage(provider) {
  const summary = card();
  summary.append(heading(msg("PROVIDERS"), provider.id, msg("Edit this provider and its model overrides."), [
    button(msg("Delete provider"), "danger", async () => {
      if (await confirmAction("Delete provider?", msg("Remove {id} and its models from the active configuration?", { id: provider.id }), "Delete provider", true)) {
        await perform(() => update({ action: "delete-provider", provider: provider.id }, msg("Provider deleted.")));
      }
    }),
  ]));
  const models = card();
  const title = node("div", "heading");
  const add = button(msg("Add model"), "primary", () => navigate("providers", provider.id, null));
  add.dataset.modelAdd = "true";
  title.append(node("h2", "", msg("Models")), add);
  models.append(title);
  if (!provider.models.length) models.append(node("p", "hint", msg("No model entries yet.")));
  else {
    const rows = node("div", "model-list");
    for (const model of provider.models) {
      const item = button("", "model-row", () => navigate("providers", provider.id, model.id));
      item.dataset.modelId = model.id;
      const label = node("span");
      label.append(node("b", "", model.name || model.id));
      if (model.name && model.name !== model.id) label.append(node("small", "muted", model.id));
      const count = Array.isArray(model.thinking?.efforts) ? model.thinking.efforts.length : 0;
      item.append(label, node("span", "badge", count ? msg(count === 1 ? "{count} thinking level" : "{count} thinking levels", { count }) : model.api ? msg("Custom API") : msg("Edit model")));
      rows.append(item);
    }
    models.append(rows);
  }
  return [summary, providerForm(provider), models];
}

function reasoningControls(model) {
  const native = state.isOmp && model?.thinking?.efforts?.length;
  const initial = model?.reasoning === false ? "off" : native ? "custom" : model?.reasoning === true ? "on" : "inherit";
  const choices = [["inherit", msg("Inherit defaults")], ["off", msg("Disabled")], ["on", msg("Enabled with defaults")]];
  if (state.isOmp) choices.push(["custom", msg("Configure thinking levels")]);
  const reasoning = choiceControl(initial, choices, { label: msg("Reasoning") });
  const mode = choiceControl(model?.thinking?.mode ?? "effort", state.modes.map((name) => [name, name]), { label: msg("Thinking mode") });
  const levels = model?.thinking?.efforts ?? [];
  const checkboxList = state.efforts.map((effort) => [effort, textInput("", { type: "checkbox", checked: levels.includes(effort) })]);
  const fieldset = node("fieldset", "wide");
  const choicesRow = node("div", "choices");
  for (const [effort, input] of checkboxList) {
    const option = node("label", "choice");
    option.append(input, node("span", "", effort));
    choicesRow.append(option);
  }
  fieldset.append(node("legend", "", msg("Allowed thinking levels")), choicesRow);
  const defaultLevel = choiceControl("", [], { label: msg("Default level") });
  const region = node("div", "thinking-region");
  const outer = node("div");
  const grid = node("div", "grid");
  grid.append(choiceField(msg("Thinking mode"), mode), choiceField(msg("Default level"), defaultLevel), fieldset);
  outer.append(grid);
  region.append(outer);
  function refreshLevels(preferred) {
    defaultLevel.replace([["", msg("Use OMP default")], ...checkboxList.filter(([, input]) => input.checked).map(([effort]) => [effort, effort])], preferred);
  }
  function open() {
    const visible = reasoning.value === "custom";
    region.dataset.open = String(visible);
    region.inert = !visible;
  }
  refreshLevels(model?.thinking?.defaultLevel ?? "");
  open();
  reasoning.element.addEventListener("change", open);
  checkboxList.forEach(([, input]) => input.addEventListener("change", () => refreshLevels(defaultLevel.value)));
  const read = () => ({ mode: mode.value, efforts: checkboxList.filter(([, input]) => input.checked).map(([effort]) => effort), defaultLevel: defaultLevel.value });
  const initialThinking = JSON.stringify(read());
  return {
    reasoning, region,
    apply(data) {
      if (reasoning.value !== initial || (reasoning.value === "custom" && JSON.stringify(read()) !== initialThinking)) {
        data.reasoning = reasoning.value;
        if (data.reasoning === "custom") data.thinking = read();
      }
    },
  };
}

function modelPage(provider, model) {
  const adding = !model;
  const section = card();
  const navigation = node("div", "model-navigation");
  const back = button("", "model-back", () => navigate("providers", provider.id));
  back.append(icon("back"), node("span", "", msg("Back to provider")));
  navigation.append(back);
  section.append(navigation, heading(msg("PROVIDERS / MODELS"), adding ? msg("Add a model") : model.name || model.id,
    adding ? msg("Add a model to {id}.", { id: provider.id }) : `${provider.id} / ${model.id}`));
  const form = node("form");
  const grid = node("div", "grid");
  const id = textInput(model?.id, { placeholder: msg("model-id or group/my-route"), maxLength: 2048, required: true });
  const display = textInput(model?.name, { placeholder: msg("Optional"), maxLength: 200 });
  const api = choiceControl(model?.api, apiOptions(model?.api, msg("Inherit provider protocol")), { label: msg("API protocol") });
  const url = textInput(model?.baseUrl, { type: "url", placeholder: msg("Inherit provider URL"), maxLength: 2048 });
  const contextWindow = textInput(model?.contextWindow, { type: "number", step: "1", min: "1", placeholder: msg("Default") });
  const maxTokens = textInput(model?.maxTokens, { type: "number", step: "1", min: "1", placeholder: msg("Default") });
  const initialImage = model ? model.image === true : true;
  const image = textInput("", { type: "checkbox", checked: initialImage });
  const thinking = reasoningControls(model);
  if (adding) grid.append(field(msg("Model ID"), id), field(msg("Display name"), display));
  else grid.append(field(msg("Display name"), display, msg("Leave blank to show the model ID."), true));
  grid.append(choiceField(msg("API protocol"), api), field(msg("Base URL"), url), field(msg("Context window"), contextWindow), field(msg("Max output tokens"), maxTokens),
    choiceField(msg("Reasoning"), thinking.reasoning), field(msg("Allow image input"), image));
  form.append(grid, thinking.region);
  const extra = [];
  if (!adding) extra.push(button(msg("Delete model"), "danger", async () => {
    if (await confirmAction("Delete model?", msg("Remove {model} from {provider}?", { model: model.id, provider: provider.id }), "Delete model", true)) {
      await perform(() => update({ action: "delete-model", provider: provider.id, model: model.id }, msg("Model deleted."), () => { editModel = undefined; }));
    }
  }));
  submitForm(form, adding ? msg("Add model") : msg("Save model"), async () => {
    const data = { action: adding ? "add-model" : "save-model", provider: provider.id, model: model?.id ?? id.value.trim() };
    changed(data, "name", display.value.trim(), model?.name ?? "");
    changed(data, "api", api.value, model?.api ?? "");
    changed(data, "baseUrl", url.value.trim(), model?.baseUrl ?? "");
    changed(data, "contextWindow", contextWindow.value === "" ? null : contextWindow.valueAsNumber, model?.contextWindow ?? null);
    changed(data, "maxTokens", maxTokens.value === "" ? null : maxTokens.valueAsNumber, model?.maxTokens ?? null);
    changed(data, "image", image.checked, initialImage);
    thinking.apply(data);
    if (!adding && Object.keys(data).length === 3) { notify("No model changes to save."); return; }
    await update(data, adding ? "Model added." : "Model saved.", () => { editModel = data.model; });
  }, extra);
  section.append(form);
  return section;
}

function backupPage() {
  const summary = card();
  summary.append(heading(msg("BACKUPS"), msg("Import & export"), msg("Move provider and model settings without sharing API keys or HTTP headers.")));
  const exporting = card(msg("Export a backup"), msg("Leave the password empty for readable JSON, or enter it twice to encrypt the backup."));
  const exportForm = node("form");
  const exportGrid = node("div", "grid");
  const newPassword = textInput("", { type: "password", autocomplete: "new-password", maxLength: 4096 });
  const repeatPassword = textInput("", { type: "password", autocomplete: "new-password", maxLength: 4096 });
  exportGrid.append(field(msg("Protection password"), newPassword), field(msg("Confirm password"), repeatPassword));
  exportForm.append(exportGrid);
  submitForm(exportForm, msg("Download backup"), async () => {
    if (newPassword.value !== repeatPassword.value) throw new Error("Passwords do not match.");
    const backup = await request("export", { password: newPassword.value }, true);
    const url = URL.createObjectURL(backup);
    const download = node("a");
    download.href = url;
    download.download = "models-backup.json";
    document.body.append(download);
    download.click();
    download.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    exportForm.reset();
    notify("Backup downloaded.");
  });
  exporting.append(exportForm);

  const importing = card(msg("Import a backup"), msg("Review the providers before writing. Existing IDs are always skipped."));
  const importForm = node("form");
  const importGrid = node("div", "grid");
  const file = textInput("", { type: "file", accept: ".json,application/json" });
  const oldPassword = textInput("", { type: "password", autocomplete: "off", maxLength: 4096 });
  const passwordField = field(msg("Backup password"), oldPassword, msg("Encrypted backups require their original password."), true);
  passwordField.hidden = true;
  const results = node("section");
  results.setAttribute("aria-live", "polite");
  let source;
  const zone = node("div", "file-zone wide");
  zone.setAttribute("role", "group");
  bind(zone, msg("Backup file"), "aria-label");
  const icon = node("span", "file-icon", "↥");
  icon.setAttribute("aria-hidden", "true");
  const description = node("div", "file-name");
  const filename = node("strong", "", msg("Drop a JSON backup here, or choose a file."));
  description.setAttribute("aria-live", "polite");
  description.append(filename, node("p", "hint", msg("JSON backup · Up to 8 MiB")));
  const actions = node("div", "actions");
  const choose = button(msg("Choose file"), "", () => file.click());
  const remove = button(msg("Remove file"), "", () => { choose.focus(); setFile(undefined); });
  remove.hidden = true;
  file.hidden = true;
  actions.append(choose, remove);
  zone.append(icon, description, actions, file);
  function setFile(next) {
    file.value = "";
    if (next && (next.size > 8 * 1024 * 1024 || !/\.json$/i.test(next.name))) {
      notify("Choose a JSON backup file of up to 8 MiB.", true);
      return;
    }
    source = next;
    bind(filename, source?.name ?? msg("Drop a JSON backup here, or choose a file."));
    bind(choose, msg(source ? "Change file" : "Choose file"));
    remove.hidden = !source;
    oldPassword.value = "";
    passwordField.hidden = true;
    oldPassword.required = false;
    results.replaceChildren();
  }
  file.addEventListener("change", () => { if (file.files[0]) setFile(file.files[0]); });
  let dragDepth = 0;
  zone.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth++;
    zone.dataset.dragging = "true";
  });
  zone.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  zone.addEventListener("dragleave", () => {
    if (dragDepth > 0 && --dragDepth === 0) delete zone.dataset.dragging;
  });
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    delete zone.dataset.dragging;
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length !== 1) { notify("Choose one backup file.", true); return; }
    setFile(files[0]);
  });
  importGrid.append(zone, passwordField);
  importForm.append(importGrid);
  submitForm(importForm, msg("Preview import"), async () => {
    results.replaceChildren();
    if (!source) throw new Error("Choose a backup file.");
    const preview = await request("preview", { backup: await source.text(), password: oldPassword.value });
    passwordField.hidden = !preview.passwordRequired;
    oldPassword.required = !!preview.passwordRequired;
    if (preview.passwordRequired) {
      notify("This backup is encrypted. Enter its password, then preview again.");
      return;
    }
    oldPassword.value = "";
    results.append(node("p", "hint", msg("Check provider IDs and Base URLs before importing:")));
    const list = node("ul", "result-list");
    for (const row of preview.rows) {
      const annotation = row.existing ? msg(" (already exists; skip)") : row.builtin ? msg(" (overrides a built-in provider)") : "";
      const item = node("li", "", `${row.id}${row.baseUrl ? ` — ${row.baseUrl}` : ""}`);
      if (annotation) item.append(node("span", "muted", annotation));
      list.append(item);
    }
    results.append(list);
    const additions = preview.rows.filter((row) => !row.existing);
    if (!additions.length) { results.append(node("p", "hint", msg("There are no new providers to import."))); return; }
    const actions = node("div", "actions");
    actions.append(button(msg(additions.length === 1 ? "Import {count} provider" : "Import {count} providers", { count: additions.length }), "primary", async () => {
      if (!(await confirmAction("Import these providers?", msg("Credentials will not be restored. Existing entries will not be overwritten."), "Import"))) return;
      await perform(async () => {
        const outcome = await request("import", { id: preview.id });
        notify(msg("Imported {added}; skipped {skipped}.", outcome));
        await loadAndRender();
      });
    }));
    results.append(actions);
  });
  importing.append(importForm, results);
  return [summary, exporting, importing];
}

function render() {
  pageMotion?.cancel();
  closeChoices();
  renderSidebar(false);
  const provider = state.providers.find((item) => item.id === selected);
  const model = provider?.models.find((item) => item.id === editModel);
  let sections;
  if (page === "backups") sections = backupPage();
  else if (addProvider) sections = [providerForm()];
  else if (provider && (editModel === null || model)) sections = [modelPage(provider, model)];
  else if (provider) sections = providerPage(provider);
  else {
    const empty = card();
    empty.append(heading(msg("PROVIDERS"), msg("Set up an endpoint"), msg("Add a provider here or restore a backup."), [
      button(msg("Add provider"), "primary", () => navigate("providers", undefined, undefined, true)),
      button(msg("Open backups"), "", () => navigate("backups")),
    ]));
    sections = [empty];
  }
  const incoming = node("div", "view");
  incoming.append(...sections);
  content.replaceChildren(incoming);
}

function changePage(show) {
  const outgoing = content.firstElementChild;
  const opacity = outgoing ? getComputedStyle(outgoing).opacity : 1;
  pageMotion?.cancel();
  if (motion.matches || !outgoing?.animate) { show(); return; }

  // Use the reference's fade easing without its full-width slide. Only one
  // page is visible at a time; the header and sidebar never animate with it.
  const easing = "cubic-bezier(.4,.4,.17,.9)";
  outgoing.inert = true;
  const exit = outgoing.animate([{ opacity }, { opacity: 0 }], { duration: 90, easing, fill: "forwards" });
  const transition = {
    cancel() {
      pageMotion = undefined;
      outgoing.inert = false;
      exit.cancel();
    },
    finish() {
      if (pageMotion !== transition) return;
      transition.cancel();
      show();
      if (motion.matches) return;
      const enter = content.firstElementChild.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 170, easing });
      const entering = {
        cancel() { pageMotion = undefined; enter.cancel(); },
        finish() { entering.cancel(); },
      };
      pageMotion = entering;
      enter.addEventListener("finish", () => { if (pageMotion === entering) pageMotion = undefined; }, { once: true });
    },
  };
  pageMotion = transition;
  exit.addEventListener("finish", transition.finish, { once: true });
}

let closingDialog = false;
function dismissDialog(result) {
  if (!dialog.open || closingDialog) return;
  if (motion.matches) { dialog.close(result); return; }
  closingDialog = true;
  dialog.dataset.closing = "true";
  const done = (event) => {
    if (event && (event.target !== dialog || event.animationName !== "dialog-out")) return;
    clearTimeout(timer);
    dialog.removeEventListener("animationend", done);
    delete dialog.dataset.closing;
    closingDialog = false;
    dialog.close(result);
  };
  const timer = setTimeout(done, 220);
  dialog.addEventListener("animationend", done);
}

$("confirm-cancel").addEventListener("click", () => dismissDialog("cancel"));
$("confirm-action").addEventListener("click", () => dismissDialog("confirm"));
dialog.addEventListener("cancel", (event) => { event.preventDefault(); dismissDialog("cancel"); });
motion.addEventListener("change", () => { if (motion.matches) pageMotion?.finish(); });
$("providers-nav").addEventListener("click", () => navigate("providers"));
$("backups-nav").addEventListener("click", () => navigate("backups"));
$("add-provider").addEventListener("click", () => navigate("providers", undefined, undefined, true));
search.addEventListener("input", renderSidebar);
try {
  if (!token) throw new Error("Open the private link printed by /endpoint-custom-web in Pi or OMP.");
  display = await request("preferences");
  applyDisplay();
  $("preferences").hidden = false;
  await loadAndRender();
  $("startup").hidden = true;
  $("workspace").hidden = false;
} catch (error) {
  connection("Not connected", "error");
  bind($("startup"), msg(error.message));
}
