const dialog = document.querySelector("#createDialog");
const qrDialog = document.querySelector("#qrDialog");
const createForm = document.querySelector("#createForm");
let currentView = "overview";
let status = { sites: [], bots: [] };
let activeSiteId = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("orbit-key") || "change-me"}`, ...options.headers },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

async function refresh() {
  try {
    status = await api("/api/status");
    render();
  } catch (error) {
    if (error.message === "Unauthorized") {
      const key = prompt("Enter the panel API key");
      if (key) localStorage.setItem("orbit-key", key);
    }
  }
}

function resourceRow(icon, name, statusText, actions) {
  return `<div class="resource"><div class="resource-name"><span class="resource-icon">${icon}</span>${escapeHtml(name)}</div><span class="status ${statusText === "running" || statusText === "connected" ? statusText : ""}">${escapeHtml(statusText)}</span><div class="actions">${actions}</div></div>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[character]);
}

function render() {
  document.querySelector("#siteCount").textContent = status.sites.filter((site) => site.status === "running").length;
  document.querySelector("#botCount").textContent = status.bots.filter((bot) => bot.status === "connected").length;
  document.querySelector("#usage").textContent = `${status.sites.length} / 3 sites · ${status.bots.length} / 3 bots`;

  document.querySelector("#siteList").innerHTML = status.sites.length
    ? status.sites.map((site) => resourceRow("W", site.name, site.status,
      `<button class="small" data-site-manage="${site.id}">Manage</button>${site.status === "running" ? `<button class="small" data-open-site="${escapeHtml(site.url)}">Open</button><button class="small" data-site-stop="${site.id}">Stop</button>` : `<button class="small" data-site-start="${site.id}">Start</button>`}<button class="small danger" data-site-delete="${site.id}">Delete</button>`)).join("")
    : `<div class="empty">No websites yet</div>`;

  document.querySelector("#botList").innerHTML = status.bots.length
    ? status.bots.map((bot) => resourceRow("B", bot.name, bot.status,
      `${bot.status === "qr" || bot.status === "connecting" ? `<button class="small" data-bot-qr="${bot.id}">QR</button>` : ""}${bot.status === "stopped" || bot.status === "disconnected" || bot.status === "logged_out" ? `<button class="small" data-bot-start="${bot.id}">Start</button>` : bot.status !== "stopped" ? `<button class="small" data-bot-stop="${bot.id}">Stop</button>` : ""}<button class="small danger" data-bot-delete="${bot.id}">Delete</button>`)).join("")
    : `<div class="empty">No WhatsApp bots yet</div>`;

  document.querySelector("#resourceList").innerHTML = [
    ...status.sites.map((site) => resourceRow("W", site.name, site.status, site.status === "running" ? `<button class="small" data-open-site="${escapeHtml(site.url)}">Open</button>` : "")),
    ...status.bots.map((bot) => resourceRow("B", bot.name, bot.status, bot.status === "qr" ? `<button class="small" data-bot-qr="${bot.id}">QR</button>` : "")),
  ].join("") || `<div class="empty">Create a website or WhatsApp bot to get started</div>`;
}

function showView(viewId, title) {
  currentView = viewId.replace("View", "");
  document.querySelectorAll(".view").forEach((view) => view.classList.add("hidden"));
  document.querySelector(`#${viewId}`).classList.remove("hidden");
  document.querySelector("#pageTitle").textContent = title;
}

async function openProject(id) {
  activeSiteId = id;
  const site = status.sites.find((item) => item.id === id);
  if (!site) return;
  document.querySelector("#projectName").textContent = site.name;
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === "sites"));
  showView("projectView", site.name);
  await loadProjectFiles();
  await loadConsole();
  await loadStartup();
}

async function loadProjectFiles(selectPath) {
  if (!activeSiteId) return;
  const { files } = await api(`/api/sites/${activeSiteId}/files`);
  const select = document.querySelector("#fileSelect");
  select.innerHTML = files.map((file) => `<option value="${escapeHtml(file)}">${escapeHtml(file)}</option>`).join("");
  const chosen = selectPath || select.value || files[0];
  if (!chosen) {
    document.querySelector("#fileEditor").value = "";
    return;
  }
  select.value = chosen;
  const file = await api(`/api/sites/${activeSiteId}/file?path=${encodeURIComponent(chosen)}`);
  document.querySelector("#fileEditor").value = file.content;
}

async function loadConsole() {
  if (!activeSiteId) return;
  try {
    const result = await api(`/api/sites/${activeSiteId}/console`);
    document.querySelector("#consoleOutput").textContent = result.logs || "No output yet.";
  } catch (error) {
    document.querySelector("#consoleOutput").textContent = error.message;
  }
}

async function loadStartup() {
  if (!activeSiteId) return;
  const [{ entryFile }, { files }] = await Promise.all([
    api(`/api/sites/${activeSiteId}/startup`),
    api(`/api/sites/${activeSiteId}/files`),
  ]);
  const options = files.filter((file) => file.endsWith(".js"));
  document.querySelector("#startupFile").innerHTML = options.map((file) => `<option value="${escapeHtml(file)}">${escapeHtml(file)}</option>`).join("");
  document.querySelector("#startupFile").value = entryFile;
}

document.querySelectorAll(".nav-item").forEach((button) => button.addEventListener("click", () => {
  currentView = button.dataset.view;
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.remove("active"));
  button.classList.add("active");
  showView(`${currentView}View`, button.textContent);
}));

document.querySelector("#createButton").addEventListener("click", () => {
  const bot = currentView === "bots";
  document.querySelector("#siteFields").classList.toggle("hidden", bot);
  document.querySelector("#botFields").classList.toggle("hidden", !bot);
  document.querySelector("#dialogTitle").textContent = bot ? "Create WhatsApp bot" : "Create website";
  dialog.showModal();
});
document.querySelector("#closeDialog").addEventListener("click", () => dialog.close());
document.querySelector("#closeQr").addEventListener("click", () => qrDialog.close());

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = new FormData(createForm);
  try {
    if (currentView === "bots") {
      await api("/api/bots", { method:"POST", body: JSON.stringify({ name:data.get("botName") }) });
    } else {
      await api("/api/sites", { method:"POST", body: JSON.stringify({ name:data.get("name"), files:[
        { name:"package.json", content:JSON.stringify({ name:String(data.get("name")).toLowerCase().replace(/[^a-z0-9-]/g, "-"), version:"1.0.0", scripts:{ start:"node index.js" } }, null, 2) },
        { name:"index.js", content:String(data.get("html")) },
      ] }) });
    }
    dialog.close();
    createForm.reset();
    await refresh();
  } catch (error) { alert(error.message); }
});

document.addEventListener("click", async (event) => {
  const target = event.target;
  try {
    if (target.dataset.siteManage) return openProject(target.dataset.siteManage);
    if (target.dataset.openSite) window.open(target.dataset.openSite, "_blank");
    if (target.dataset.siteStop) await api(`/api/sites/${target.dataset.siteStop}/stop`, { method:"POST" });
    if (target.dataset.siteStart) await api(`/api/sites/${target.dataset.siteStart}/start`, { method:"POST" });
    if (target.dataset.siteDelete && confirm("Delete this website?")) await api(`/api/sites/${target.dataset.siteDelete}`, { method:"DELETE" });
    if (target.dataset.botDelete && confirm("Delete this bot?")) await api(`/api/bots/${target.dataset.botDelete}`, { method:"DELETE" });
    if (target.dataset.botStart) await api(`/api/bots/${target.dataset.botStart}/start`, { method:"POST" });
    if (target.dataset.botStop) await api(`/api/bots/${target.dataset.botStop}/stop`, { method:"POST" });
    if (target.dataset.botQr) {
      const qr = await api(`/api/bots/${target.dataset.botQr}/qr`);
      if (qr.qr) {
        document.querySelector("#qrImage").src = qr.qr;
        qrDialog.showModal();
      } else alert(`Bot status: ${qr.status}`);
    }
    if (target.dataset.siteStop || target.dataset.siteStart || target.dataset.siteDelete || target.dataset.botStart || target.dataset.botStop || target.dataset.botDelete) await refresh();
  } catch (error) {
    alert(error.message);
  }
});

document.querySelector("#backToSites").addEventListener("click", () => showView("sitesView", "Websites"));
document.querySelectorAll(".project-tab").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll(".project-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
  const selected = button.dataset.projectTab;
  document.querySelectorAll(".project-view").forEach((view) => view.classList.add("hidden"));
  document.querySelector(`#project${selected[0].toUpperCase()}${selected.slice(1)}View`).classList.remove("hidden");
}));
document.querySelector("#fileSelect").addEventListener("change", () => loadProjectFiles().catch((error) => alert(error.message)));
document.querySelector("#newFileButton").addEventListener("click", async () => {
  const file = prompt("New file path (for example src/app.js)");
  if (!file) return;
  try {
    await api(`/api/sites/${activeSiteId}/file`, { method:"PUT", body:JSON.stringify({ path:file, content:"" }) });
    await loadProjectFiles(file);
    await loadStartup();
  } catch (error) { alert(error.message); }
});
document.querySelector("#deleteFileButton").addEventListener("click", async () => {
  const file = document.querySelector("#fileSelect").value;
  if (!file || !confirm(`Delete ${file}?`)) return;
  try {
    await api(`/api/sites/${activeSiteId}/file?path=${encodeURIComponent(file)}`, { method:"DELETE" });
    await loadProjectFiles();
    await loadStartup();
  } catch (error) { alert(error.message); }
});
document.querySelector("#saveFile").addEventListener("click", async () => {
  const file = document.querySelector("#fileSelect").value;
  if (!file) return alert("Select or create a file first");
  try {
    const result = await api(`/api/sites/${activeSiteId}/file`, { method:"PUT", body:JSON.stringify({ path:file, content:document.querySelector("#fileEditor").value }) });
    document.querySelector("#fileMessage").textContent = result.restarted ? "Saved. The app container restarted." : "Saved. Start the website to apply changes.";
    await loadConsole();
  } catch (error) { alert(error.message); }
});
document.querySelector("#refreshConsole").addEventListener("click", () => loadConsole());
document.querySelector("#saveStartup").addEventListener("click", async () => {
  try {
    const result = await api(`/api/sites/${activeSiteId}/startup`, { method:"PUT", body:JSON.stringify({ entryFile:document.querySelector("#startupFile").value }) });
    document.querySelector("#startupMessage").textContent = `Startup file set to ${result.entryFile}`;
    await loadConsole();
  } catch (error) { alert(error.message); }
});

refresh();
