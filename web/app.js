const $ = (id) => document.getElementById(id);
const content = $("content");
const dialog = $("confirm-dialog");
const search = $("search");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const token = readToken();
let state;
let page = "providers";
let selected;
let editModel;
let addProvider = false;
let busy = false;
let noticeTimer;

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
  if (label !== undefined) result.textContent = label;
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
  badge.replaceChildren(node("span"), document.createTextNode(label));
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
  notice.replaceChildren(document.createTextNode(message));
  if (reload) notice.append(button("Reload settings", "", () => perform(loadAndRender)));
  notice.hidden = false;
  if (!error) noticeTimer = setTimeout(() => { notice.hidden = true; }, 4100);
}

async function perform(operation) {
  if (busy) return;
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
      else content.querySelector("h1")?.focus({ preventScroll: true });
    }
  }
}

function confirmAction(title, detail, action) {
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = detail;
  $("confirm-action").textContent = action;
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

function textInput(value, attributes = {}) {
  const input = node("input");
  Object.assign(input, { type: "text", value: value ?? "", autocomplete: "off", ...attributes });
  return input;
}

function select(value, entries) {
  const result = node("select");
  for (const [id, label] of entries) {
    const option = node("option", "", label);
    option.value = id;
    result.append(option);
  }
  result.value = value ?? "";
  return result;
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
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void perform(submit);
  });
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

function renderSidebar() {
  for (const kind of ["providers", "backups"]) {
    const nav = $(`${kind}-nav`);
    if (kind === page) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("provider-nav").hidden = page !== "providers";
  const list = $("provider-list");
  const before = new Map([...list.children].map((item) => [item.dataset.item, item.getBoundingClientRect()]));
  const query = search.value.trim().toLowerCase();
  list.replaceChildren();
  const providers = [...state.providers].sort((a, b) => a.id.localeCompare(b.id));
  for (const provider of providers) {
    if (!`${provider.id} ${provider.api ?? ""} ${provider.baseUrl ?? ""}`.toLowerCase().includes(query)) continue;
    const item = button(provider.id, "provider-item", () => navigate("providers", provider.id));
    item.dataset.item = provider.id;
    if (!addProvider && selected === provider.id) item.setAttribute("aria-current", "true");
    const count = provider.models.length;
    item.append(node("small", "", `${count} model${count === 1 ? "" : "s"}`));
    list.append(item);
  }
  if (!list.children.length) list.append(node("p", "hint", query ? "No matching providers." : "No providers yet."));
  moveElements(list, before);
}

function navigate(next, provider = selected, model, adding = false) {
  page = next;
  selected = provider;
  editModel = model;
  addProvider = adding;
  render();
  content.querySelector("h1")?.focus({ preventScroll: true });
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
  if (value && !state.apis.includes(value)) entries.push([value, `${value} (current)`]);
  return entries;
}

function changed(body, key, value, initial) {
  if (value !== initial) body[key] = value;
}

function providerForm(provider) {
  const adding = !provider;
  const section = card(adding ? undefined : "Provider defaults", adding ? undefined : "Models inherit the protocol and URL unless they have their own override.");
  if (adding) section.append(heading("PROVIDERS / NEW", "Add a provider", "Set an endpoint and add the first model by ID."));
  const form = node("form");
  const grid = node("div", "grid");
  const id = textInput("", { placeholder: "my-provider", required: true, maxLength: 120, pattern: "[a-zA-Z0-9][a-zA-Z0-9_.\\-]*" });
  const first = textInput("", { placeholder: "model-id or group/my-route", required: true, maxLength: 2048 });
  const api = select(provider?.api, apiOptions(provider?.api, "Select a protocol"));
  api.required = adding;
  const url = textInput(provider?.baseUrl, { type: "url", placeholder: "https://api.example.com/v1", required: adding, maxLength: 2048 });
  const secret = textInput("", { type: "password", autocomplete: "new-password", maxLength: 8192 });
  const clearKey = textInput("", { type: "checkbox" });
  if (adding) grid.append(field("Provider ID", id), field("First model ID", first));
  grid.append(field("API protocol", api), field("Base URL", url));
  grid.append(field("API key", secret, provider?.hasKey ? "A key is set. Leave blank to keep it." : "Optional. Leave blank for a keyless endpoint."));
  if (provider?.hasKey) grid.append(field("Clear the saved API key", clearKey));
  form.append(grid);
  submitForm(form, adding ? "Add provider" : "Save provider", async () => {
    const providerId = adding ? id.value.trim() : provider.id;
    const data = { action: adding ? "add-provider" : "save-provider", provider: providerId };
    if (adding) {
      data.model = first.value.trim();
      if (state.builtins.includes(providerId)) {
        if (!(await confirmAction("Override a built-in provider?", `Adding ${providerId} can override a built-in provider.`, "Override"))) return;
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
  }, adding ? [button("Cancel", "", () => navigate("providers"))] : []);
  section.append(form);
  return section;
}

function providerPage(provider) {
  const summary = card();
  summary.append(heading("PROVIDERS", provider.id, "Edit this provider and its model overrides.", [
    button("Delete provider", "danger", async () => {
      if (await confirmAction("Delete provider?", `Remove ${provider.id} and its models from the active configuration?`, "Delete provider")) {
        await perform(() => update({ action: "delete-provider", provider: provider.id }, "Provider deleted."));
      }
    }),
  ]));
  const models = card();
  const title = node("div", "heading");
  title.append(node("h2", "", "Models"), button("Add model", "primary", () => navigate("providers", provider.id, null)));
  models.append(title);
  if (!provider.models.length) models.append(node("p", "hint", "No model entries yet."));
  else {
    const rows = node("div", "model-list");
    for (const model of provider.models) {
      const item = button("", "model-row", () => navigate("providers", provider.id, model.id));
      const label = node("span");
      label.append(node("b", "", model.name || model.id));
      if (model.name && model.name !== model.id) label.append(node("small", "muted", model.id));
      const count = Array.isArray(model.thinking?.efforts) ? model.thinking.efforts.length : 0;
      item.append(label, node("span", "badge", count ? `${count} thinking levels` : model.api ? "Custom API" : "Edit model"));
      rows.append(item);
    }
    models.append(rows);
  }
  return [summary, providerForm(provider), models];
}

function reasoningControls(model) {
  const native = state.isOmp && model?.thinking?.efforts?.length;
  const initial = model?.reasoning === false ? "off" : native ? "custom" : model?.reasoning === true ? "on" : "inherit";
  const choices = [["inherit", "Inherit defaults"], ["off", "Disabled"], ["on", "Enabled with defaults"]];
  if (state.isOmp) choices.push(["custom", "Configure thinking levels"]);
  const reasoning = select(initial, choices);
  const mode = select(state.modes.includes(model?.thinking?.mode) ? model.thinking.mode : "effort", state.modes.map((name) => [name, name]));
  const levels = model?.thinking?.efforts ?? [];
  const checkboxList = state.efforts.map((effort) => [effort, textInput("", { type: "checkbox", checked: levels.includes(effort) })]);
  const fieldset = node("fieldset", "wide");
  const choicesRow = node("div", "choices");
  for (const [effort, input] of checkboxList) {
    const option = node("label", "choice");
    option.append(input, node("span", "", effort));
    choicesRow.append(option);
  }
  fieldset.append(node("legend", "", "Allowed thinking levels"), choicesRow);
  const defaultLevel = node("select");
  const region = node("div", "thinking-region");
  const outer = node("div");
  const grid = node("div", "grid");
  grid.append(field("Thinking mode", mode), field("Default level", defaultLevel), fieldset);
  outer.append(grid);
  region.append(outer);
  function refreshLevels(preferred) {
    const next = select(preferred, [["", "Use OMP default"], ...checkboxList.filter(([, input]) => input.checked).map(([effort]) => [effort, effort])]);
    const value = next.value;
    defaultLevel.replaceChildren(...next.options);
    defaultLevel.value = value || "";
  }
  function open() {
    const visible = reasoning.value === "custom";
    region.dataset.open = String(visible);
    region.inert = !visible;
  }
  refreshLevels(model?.thinking?.defaultLevel ?? "");
  open();
  reasoning.addEventListener("change", open);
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
  section.append(heading("PROVIDERS / MODELS", adding ? "Add a model" : model.name || model.id,
    adding ? `Add a model to ${provider.id}.` : `${provider.id} / ${model.id}`, [button("Back to provider", "", () => navigate("providers", provider.id))]));
  const form = node("form");
  const grid = node("div", "grid");
  const id = textInput(model?.id, { placeholder: "model-id or group/my-route", maxLength: 2048, required: true });
  const display = textInput(model?.name, { placeholder: "Optional", maxLength: 200 });
  const api = select(model?.api, apiOptions(model?.api, "Inherit provider protocol"));
  const url = textInput(model?.baseUrl, { type: "url", placeholder: "Inherit provider URL", maxLength: 2048 });
  const contextWindow = textInput(model?.contextWindow, { type: "number", step: "1", min: "1", placeholder: "Default" });
  const maxTokens = textInput(model?.maxTokens, { type: "number", step: "1", min: "1", placeholder: "Default" });
  const initialImage = model ? model.image === true : true;
  const image = textInput("", { type: "checkbox", checked: initialImage });
  const thinking = reasoningControls(model);
  if (adding) grid.append(field("Model ID", id), field("Display name", display));
  else grid.append(field("Display name", display, "Leave blank to show the model ID.", true));
  grid.append(field("API protocol", api), field("Base URL", url), field("Context window", contextWindow), field("Max output tokens", maxTokens),
    field("Reasoning", thinking.reasoning), field("Allow image input", image));
  form.append(grid, thinking.region);
  const extra = [];
  if (!adding) extra.push(button("Delete model", "danger", async () => {
    if (await confirmAction("Delete model?", `Remove ${model.id} from ${provider.id}?`, "Delete model")) {
      await perform(() => update({ action: "delete-model", provider: provider.id, model: model.id }, "Model deleted.", () => { editModel = undefined; }));
    }
  }));
  submitForm(form, adding ? "Add model" : "Save model", async () => {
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
  summary.append(heading("BACKUPS", "Import & export", "Move provider and model settings without sharing API keys or HTTP headers."));
  const exporting = card("Export a backup", "Leave the password empty for readable JSON, or enter it twice to encrypt the backup.");
  const exportForm = node("form");
  const exportGrid = node("div", "grid");
  const newPassword = textInput("", { type: "password", autocomplete: "new-password", maxLength: 4096 });
  const repeatPassword = textInput("", { type: "password", autocomplete: "new-password", maxLength: 4096 });
  exportGrid.append(field("Protection password", newPassword), field("Confirm password", repeatPassword));
  exportForm.append(exportGrid);
  submitForm(exportForm, "Download backup", async () => {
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

  const importing = card("Import a backup", "Review the providers before writing. Existing IDs are always skipped.");
  const importForm = node("form");
  const importGrid = node("div", "grid");
  const file = textInput("", { type: "file", accept: ".json,application/json", required: true });
  const oldPassword = textInput("", { type: "password", autocomplete: "off", maxLength: 4096 });
  const passwordField = field("Backup password", oldPassword, "Encrypted backups require their original password.", true);
  passwordField.hidden = true;
  const results = node("section");
  results.setAttribute("aria-live", "polite");
  file.addEventListener("change", () => {
    oldPassword.value = "";
    passwordField.hidden = true;
    oldPassword.required = false;
    results.replaceChildren();
  });
  importGrid.append(field("Backup file", file, "Choose a JSON backup of up to 8 MiB.", true), passwordField);
  importForm.append(importGrid);
  submitForm(importForm, "Preview import", async () => {
    results.replaceChildren();
    const source = file.files[0];
    if (!source || source.size > 8 * 1024 * 1024) throw new Error("Choose a backup file of up to 8 MiB.");
    const preview = await request("preview", { backup: await source.text(), password: oldPassword.value });
    passwordField.hidden = !preview.passwordRequired;
    oldPassword.required = !!preview.passwordRequired;
    if (preview.passwordRequired) {
      notify("This backup is encrypted. Enter its password, then preview again.");
      return;
    }
    oldPassword.value = "";
    results.append(node("p", "hint", "Check provider IDs and Base URLs before importing:"));
    const list = node("ul", "result-list");
    for (const row of preview.rows) {
      const annotation = row.existing ? " (already exists; skip)" : row.builtin ? " (overrides a built-in provider)" : "";
      list.append(node("li", "", `${row.id}${row.baseUrl ? ` — ${row.baseUrl}` : ""}${annotation}`));
    }
    results.append(list);
    const additions = preview.rows.filter((row) => !row.existing);
    if (!additions.length) { results.append(node("p", "hint", "There are no new providers to import.")); return; }
    const actions = node("div", "actions");
    actions.append(button(`Import ${additions.length} provider${additions.length === 1 ? "" : "s"}`, "primary", async () => {
      if (!(await confirmAction("Import these providers?", "Credentials will not be restored. Existing entries will not be overwritten.", "Import"))) return;
      await perform(async () => {
        const outcome = await request("import", { id: preview.id });
        notify(`Imported ${outcome.added}; skipped ${outcome.skipped}.`);
        await loadAndRender();
      });
    }));
    results.append(actions);
  });
  importing.append(importForm, results);
  return [summary, exporting, importing];
}

function render() {
  renderSidebar();
  const provider = state.providers.find((item) => item.id === selected);
  const model = provider?.models.find((item) => item.id === editModel);
  let sections;
  if (page === "backups") sections = backupPage();
  else if (addProvider) sections = [providerForm()];
  else if (provider && (editModel === null || model)) sections = [modelPage(provider, model)];
  else if (provider) sections = providerPage(provider);
  else {
    const empty = card();
    empty.append(heading("PROVIDERS", "Set up an endpoint", "Add a provider here or restore a backup.", [
      button("Add provider", "primary", () => navigate("providers", undefined, undefined, true)),
      button("Open backups", "", () => navigate("backups")),
    ]));
    sections = [empty];
  }
  content.replaceChildren(...sections);
  if (!motion.matches) content.animate?.([{ opacity: 0, transform: "translateY(9px)" }, { opacity: 1, transform: "translateY(0)" }], {
    duration: 220, easing: "cubic-bezier(.2,.75,.25,1)",
  });
}

$("confirm-cancel").addEventListener("click", () => dialog.close("cancel"));
$("confirm-action").addEventListener("click", () => dialog.close("confirm"));
$("providers-nav").addEventListener("click", () => navigate("providers"));
$("backups-nav").addEventListener("click", () => navigate("backups"));
$("add-provider").addEventListener("click", () => navigate("providers", undefined, undefined, true));
search.addEventListener("input", renderSidebar);
try {
  if (!token) throw new Error("Open the private link printed by /endpoint-custom-web in Pi or OMP.");
  await loadAndRender();
  $("startup").hidden = true;
  $("workspace").hidden = false;
} catch (error) {
  connection("Not connected", "error");
  $("startup").textContent = error.message;
}
