"use strict";

const $ = selector => document.querySelector(selector);
const esc = value => String(value == null ? "" : value).replace(
  /[&<>"']/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])
);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,10);
const defaultPersona = {id:"default", name:"Без личности", prompt:""};
const MAX_ATTACHMENTS = 500;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 100 * 1024 * 1024;
const colors = {
  red:"#ff9696",green:"#96dcaa",blue:"#91b8ff",yellow:"#ffda83",
  orange:"#ffb782",purple:"#c8a7ff",pink:"#f8aedc",cyan:"#86e3e8",gray:"#a0aec2"
};
const sizes = {small:".8em",big:"1.3em",huge:"1.7em"};
const formatHint = (
  "Можно использовать Markdown, блоки кода с указанием языка, таблицы, " +
  "==выделение==, {red:цветной текст}, {mark-yellow:фон}, " +
  "{big:крупный}, {small:мелкий}, {huge:огромный}. Цвета: " +
  Object.keys(colors).join(", ") + ". Используй оформление умеренно."
);

const state = {
  chats:[],
  models:[],
  otherModels:[],
  healthUpdated:0,
  healthUnavailable:false,
  legacyCatalog:false,
  approximate:false,
  catalogOffline:false,
  catalogStale:false,
  catalogUpdated:0,
  current:null,
  settings:{
    personas:[{...defaultPersona}],
    persona:"default",
    model:"",
    about:"",
    temp:null,
    hint:true,
    favorites:[],
    webMode:"auto",
    reasoningByModel:{},
    imageContext:"history",
    textHistory:"all"
  }
};

let busy = false;
let searching = false;
let fileBusy = false;
let controller = null;
let pending = [];
let chatQueue = Promise.resolve();
let settingsQueue = Promise.resolve();
let settingsTimer = null;
let paintTimer = null;
let openSequence = 0;
let modelMode = "select";
let modelType = "all";
let modelChat = null;
let previewURL = "";
let codeCounter = 0;
const codeStore = new Map();
const codePreferences = new Map();

const log = $("#log");
const workspace = $("#workspace");
const effortLabels = new Map(Array.from($("#reasoningEffort").options, option => [option.value, option.text]));
const messagesElement = $("#messages");
const input = $("#input");
const mobileLayout = matchMedia("(max-width: 760px)");
const touchKeyboard = matchMedia("(pointer: coarse)");

// Safari с клавиатурой меняет visualViewport, сохраняя высоту layout viewport.
function fitKeyboard() {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  if (touchKeyboard.matches && viewport?.scale === 1 && viewport.height < window.innerHeight - 1) {
    root.style.setProperty("--chat-viewport-height", viewport.height + "px");
  } else {
    root.style.removeProperty("--chat-viewport-height");
  }
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
fitKeyboard();

function setDrawer(open, restoreFocus=false) {
  open = open && mobileLayout.matches;
  const sidebar = $("#sidebar");
  sidebar.classList.toggle("open", open);
  sidebar.inert = mobileLayout.matches && !open;
  $("main").inert = open;
  $("#drawerShade").hidden = !open;
  $("#menuButton").setAttribute("aria-expanded", String(mobileLayout.matches ? open : !sidebar.hidden));
  if (open) $("#closeSidebar").focus();
  else if (restoreFocus && mobileLayout.matches) $("#menuButton").focus();
}

let historyCollapsed = false;
try { historyCollapsed = localStorage.getItem("chat-history-collapsed") === "true"; } catch (_) {}

function syncSidebar() {
  const collapsed = !mobileLayout.matches && historyCollapsed;
  $("#sidebar").hidden = collapsed;
  $("#menuButton").hidden = $("#newShortcut").hidden = !mobileLayout.matches && !collapsed;
  setDrawer(false);
}

function toggleHistory(show) {
  if (mobileLayout.matches) return setDrawer(show, true);
  historyCollapsed = !show;
  try { localStorage.setItem("chat-history-collapsed", String(historyCollapsed)); } catch (_) {}
  syncSidebar();
  $(show ? "#closeSidebar" : "#menuButton").focus();
}

function notice(text) {
  $("#status").textContent = text || "";
}

function currentModel() {
  return state.models.find(item => item.id === state.current?.model);
}

const statusLabels = {
  operational:"Работает", degraded:"Есть сбои", outage:"Отказ",
  idle:"Нет запросов", skipped:"Не отслеживается",
  unknown:"Нет данных", stale:"Не проверено", missing:"Нет в списке"
};

function modelStatus(model) {
  if (!state.catalogOffline && model?.health) return model.health.status;
  if (state.catalogStale) return "stale";
  if (!model) return "missing";
  switch (model.route_status) {
    case "operational": return "operational";
    case "degraded": case "partial_outage": return "degraded";
    case "down": case "outage": case "major_outage": case "unavailable": return "outage";
    default: return "unknown";
  }
}

function noAccess(model) {
  return !state.catalogStale && model?.available === false;
}

function statusDescription(model, status) {
  const parts = [statusLabels[status]];
  if (noAccess(model)) parts.push("Нет доступа по ключу");
  if (!state.catalogStale && model?.available === true) parts.push("Доступ разрешён");
  if (!model?.health && model?.route_status && !state.catalogStale) parts.push("По данным маршрута");
  return parts.join(" · ");
}

// Идентификаторы для запросов и поиска остаются без изменений.
function modelTitle(id) {
  const [name, ...routes] = id.split("/").pop().split("@");
  const brands = {gpt:"GPT", claude:"Claude", deepseek:"DeepSeek", gemini:"Gemini", glm:"GLM", qwen:"Qwen",
    grok:"Grok", mistral:"Mistral", kimi:"Kimi", seedream:"Seedream", minimax:"MiniMax", gemma:"Gemma"};
  const parts = name.split("-");
  if (!Object.hasOwn(brands, parts[0])) return id.split("/").pop();
  parts[0] = brands[parts[0]];
  const title = parts.map(word => word.replace(/^[a-z](?![0-9])/, c => c.toUpperCase())).join(" ");
  return [title, ...routes].join("@");
}

function reasoningFor(model) {
  const effort = state.settings.reasoningByModel[model?.id];
  return effortLabels.has(effort) ? effort : "auto";
}

function persona() {
  return state.settings.personas.find(
    item => item.id === state.settings.persona
  ) || state.settings.personas[0];
}

function safeURL(value) {
  if (typeof value !== "string") return "";
    if (/^\/api\/uploads\/[a-f0-9]{32}\/preview\/[0-9]{1,3}$/.test(value)) {
    return value;
  }
  if (/^\/api\/assets\/[a-f0-9]{32}\.(png|jpg|webp|gif)$/.test(value)) return value;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(value)) {
    return value;
  }
  try {
    const url = new URL(value);
    return ["http:","https:"].includes(url.protocol) ? url.href : "";
  } catch (_) {
    return "";
  }
}

async function api(path, options) {
  const response = await fetch(path, options);
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    throw new Error(raw.slice(0,1200) || "Пустой ответ локального сервера");
  }

  if (!response.ok || data?.error) {
    const error = new Error(
      data?.error?.message || JSON.stringify(data.error || data)
    );
    error.diagnosticId = data?.error?.diagnostic_id || null;
    throw error;
  }
  return data;
}

function put(path, body) {
  return api(path, {
    method:"PUT",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify(body)
  });
}

function flushSettings() {
  if (settingsTimer === null) return settingsQueue;
  clearTimeout(settingsTimer);
  settingsTimer = null;
  const snapshot = JSON.parse(JSON.stringify(state.settings));
  settingsQueue = settingsQueue.catch(() => {}).then(() => put("/api/settings", snapshot));
  return settingsQueue;
}

function saveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => flushSettings().catch(error => notice(
    "Не удалось сохранить настройки: " + error.message
  )), 250);
}

function saveChat(chat = state.current) {
  if (!chat || !chat.messages.length) return Promise.resolve();
  chat.updated = Date.now();
  const snapshot = JSON.parse(JSON.stringify(chat));

  const task = chatQueue.catch(() => {}).then(async () => {
    await put("/api/chats/" + snapshot.id, snapshot);
    state.chats = state.chats.filter(item => item.id !== snapshot.id);
    state.chats.push({
      id:snapshot.id,
      title:snapshot.title,
      updated:snapshot.updated
    });
    state.chats.sort((a,b) => b.updated - a.updated);
    renderSidebar();
  });

  chatQueue = task.catch(() => {});
  return task;
}

function makeChat() {
  return {
    id:uid(),
    title:"",
    created:Date.now(),
    updated:Date.now(),
    model:state.settings.model,
    imageContext:state.settings.imageContext,
    messages:[]
  };
}

function canonicalModelId(value) {
  if (typeof value!=="string") return "";

  const exact = state.models.find(item=>item.id===value);
  if (exact) return exact.id;

  const matches = state.models.filter(
    item=>item.id.split("/").pop()===value
  );
  return matches.length===1 ? matches[0].id : "";
}

function normalizeModel() {
  if (!state.models.length || !state.current) return;

  const usable = state.models.filter(item => !noAccess(item) && modelStatus(item) !== "outage");
  const preferred = usable.find(
    item=>!item.img && item.tier==="Basic" && !item.variant
  ) || usable[0] || state.models[0];

  // Временное исчезновение из каталога не должно менять адресата следующего запроса.
  const resolve = id => canonicalModelId(id) || (typeof id === "string" && id.includes("/") ? id : "");
  state.settings.model = resolve(state.settings.model) || preferred.id;
  state.current.model = resolve(state.current.model) || state.settings.model;
  state.settings.favorites = [...new Set(state.settings.favorites.map(resolve).filter(Boolean))];
}


function newChat() {
  if (busy || fileBusy) return;
  openSequence++;
  state.current = makeChat();
  $("#chatSearch").value = "";
  normalizeModel();
  pending = [];
  input.value = "";
  resizeInput();
  renderPending();
  render();
  renderSidebar();
  renderHeader();
  notice("");
  setDrawer(false, true);
  if (!mobileLayout.matches) input.focus();
}

async function openChat(id, initial=false) {
  if (busy || fileBusy) return;
  const sequence = ++openSequence;
  try {
    const chat = await api("/api/chats/" + id);
    if (sequence !== openSequence || busy || fileBusy) return;
    if (initial && (input.value || pending.length || state.current.messages.length || !$("#modelsModal").hidden)) return;
    if (!Array.isArray(chat.messages)) throw new Error("Повреждён список сообщений");

    chat.messages = chat.messages.filter(
      item => item && ["user","assistant"].includes(item.role)
    );
    state.current = chat;
    normalizeModel();
    pending = [];
    input.value = "";
    resizeInput();
    renderPending();
    render();
    renderSidebar();
    renderHeader();
    notice("");
    setDrawer(false, $("#sidebar").classList.contains("open"));
  } catch (error) {
    notice(error.message);
  }
}


/* Безопасный Markdown: HTML ответа не исполняется. */

function inlineMarkdown(source) {
  const placeholders = [];
  const token = html => "\u0000" + (placeholders.push(html)-1) + "\u0000";
  let text = esc(String(source).replace(/\u0000/g, ""));

  text = text.replace(/`([^`\n]+)`/g, (_,value) =>
    token("<code>" + value + "</code>")
  );
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_,label,url) => token(
      '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' +
      label + "</a>"
    )
  );
  text = text
    .replace(/\*\*\*(.+?)\*\*\*/g,"<b><i>$1</i></b>")
    .replace(/\*\*(.+?)\*\*/g,"<b>$1</b>")
    .replace(/\*([^*\n]+)\*/g,"<i>$1</i>")
    .replace(/~~(.+?)~~/g,"<s>$1</s>")
    .replace(/==(.+?)==/g,"<mark>$1</mark>");

  const colorPattern = new RegExp(
    "\\{(mark-)?(" + Object.keys(colors).join("|") + "):([^{}]+)\\}", "g"
  );

  for (let n=0; n<3; n++) {
    text = text.replace(colorPattern, (_,background,color,value) =>
      '<span style="' +
      (background ? "background:"+colors[color]+"44" : "color:"+colors[color]) +
      '">' + value + "</span>"
    );
    text = text.replace(/\{(small|big|huge):([^{}]+)\}/g, (_,size,value) =>
      '<span style="font-size:'+sizes[size]+'">'+value+"</span>"
    );
  }
  return text.replace(/\u0000(\d+)\u0000/g, (_,index) => placeholders[+index] || "");
}

function codeHTML(text, language, key) {
  const id = String(++codeCounter);
  codeStore.set(id, {text,language,key});
  const wrapped = !!codePreferences.get(key);
  const lines = text.split("\n").map((line,index) =>
    '<span class="code-line" data-n="'+(index+1)+'">'+esc(line)+"</span>"
  ).join("\n");

  return '<div class="code'+(wrapped?" wrapped":"")+'" data-code="'+id+'">' +
    '<div class="code-header"><span>'+esc(language || "ТЕКСТ")+
    " · "+text.split("\n").length+' строк</span><div class="spacer"></div>'+
    '<button data-code-action="copy">Копировать</button>'+
    '<button data-code-action="download">Скачать</button>'+
    '<button data-code-action="wrap">'+(wrapped?"Без переноса":"Перенос")+
    '</button></div><pre><code>'+lines+"</code></pre></div>";
}

function markdown(source, prefix="m", depth=0) {
  if (depth > 10) return "<p>"+esc(source)+"</p>";
  const lines = String(source || "").replace(/\r/g,"").split("\n");
  const result = [];
  let index = 0, block = 0;

  const listPattern = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
  const rule = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
  const tableSeparator = line =>
    /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
  const startsBlock = line =>
    /^\s*(`{3,}|~{3,})/.test(line) ||
    /^#{1,6}\s|^>/.test(line) ||
    listPattern.test(line) ||
    rule.test(line);

  while (index < lines.length) {
    const line = lines[index];
    let match;

    if (!line.trim()) { index++; continue; }

    if ((match=line.match(/^\s*(`{3,}|~{3,})\s*([^\s]*)/))) {
      const fence = match[1], language = match[2] || "";
      const close = new RegExp("^\\s*"+fence[0]+"{"+fence.length+",}\\s*$");
      const code = [];
      index++;
      while (index<lines.length && !close.test(lines[index])) {
        code.push(lines[index++]);
      }
      if (index<lines.length) index++;
      result.push(codeHTML(code.join("\n"),language,prefix+":"+(block++)));
      continue;
    }

    if ((match=line.match(/^(#{1,6})\s+(.*)/))) {
      const level = match[1].length;
      result.push("<h"+level+">"+inlineMarkdown(match[2])+"</h"+level+">");
      index++;
      continue;
    }

    if (rule.test(line)) {
      result.push("<hr>"); index++; continue;
    }

    if (/^>/.test(line)) {
      const quote = [];
      while (index<lines.length && /^>/.test(lines[index])) {
        quote.push(lines[index++].replace(/^>\s?/,""));
      }
      result.push("<blockquote>"+
        markdown(quote.join("\n"),prefix+":q"+index,depth+1)+
        "</blockquote>");
      continue;
    }

    if (line.includes("|") && index+1<lines.length &&
        tableSeparator(lines[index+1])) {
      const row = value => value.trim().replace(/^\||\|$/g,"")
        .split("|").map(cell=>inlineMarkdown(cell.trim()));
      const header = row(line), rows = [];
      index += 2;
      while (index<lines.length && lines[index].trim() &&
             lines[index].includes("|")) {
        rows.push(row(lines[index++]));
      }
      result.push(
        '<div class="table-wrap"><table><thead><tr>'+
        header.map(cell=>"<th>"+cell+"</th>").join("")+
        "</tr></thead><tbody>"+
        rows.map(cells=>"<tr>"+cells.map(cell=>"<td>"+cell+"</td>").join("")+
        "</tr>").join("")+"</tbody></table></div>"
      );
      continue;
    }

    if ((match=line.match(listPattern))) {
      const ordered = /^\d/.test(match[1]);
      const tag = ordered ? "ol" : "ul";
      const items = [];
      while (index<lines.length &&
             (match=lines[index].match(listPattern)) &&
             /^\d/.test(match[1])===ordered) {
        items.push("<li>"+inlineMarkdown(match[2])+"</li>");
        index++;
      }
      result.push("<"+tag+">"+items.join("")+"</"+tag+">");
      continue;
    }

    const paragraph = [inlineMarkdown(lines[index++])];
    while (
      index<lines.length && lines[index].trim() &&
      !startsBlock(lines[index]) &&
      !(lines[index].includes("|") && index+1<lines.length &&
        tableSeparator(lines[index+1]))
    ) {
      paragraph.push(inlineMarkdown(lines[index++]));
    }
    result.push("<p>"+paragraph.join("<br>")+"</p>");
  }

  return result.join("");
}


/* Отображение */

function attachmentsHTML(message) {
  return (message.atts || []).map(attachment => {
    const preview = safeURL(
      attachment.type === "image"
        ? attachment.url
        : attachment.preview
    );

    if (preview) {
      return '<img src="' + esc(preview) +
        '" alt="' + esc(attachment.name || "Изображение") +
        '" title="' + esc(attachmentDetails(attachment)) +
        '" loading="lazy" referrerpolicy="no-referrer">';
    }

    const suffix = attachment.archive
      ? " · ZIP · " + attachment.readableCount + " поддерживаемых"
      : "";

    return '<span class="chip" title="' +
      esc(attachmentDetails(attachment)) + '">' +
      esc((attachment.name || "Файл") + suffix) +
      "</span>";
  }).join("");
}

function messageHTML(message, index) {
  if (message.role === "user") {
    const hasAttachments = Boolean(message.atts?.length);
    let html =
      '<div class="attachments">' + attachmentsHTML(message) +
      '</div><div class="user-text">' + esc(message.content || "") + "</div>";

    if (message.attachmentsDisabled) {
      html += '<div class="warning">' +
        'Вложения сохранены, но не передаются модели. ' +
        'Текст сообщения остаётся доступен для контекста.</div>';
    } else if (failedTurnAt(state.current.messages, index) && !busy) {
      html += '<div class="warning">' +
        'Этот запрос не завершился успешно и не войдёт в контекст ' +
        'следующих сообщений. Кнопка «Повторить» отправит его заново.</div>';
    }

    if (hasAttachments) {
      html += '<div class="actions"><button ' +
        'data-action="toggle-attachments" data-i="' + index + '"' +
        (busy || fileBusy ? " disabled" : "") + ">" +
        (message.attachmentsDisabled
          ? "Снова передавать вложения"
          : "Не передавать вложения") +
        "</button></div>";
    }

    return html;
  }

  let html = '<div class="meta author"><svg class="orbit-mark" aria-hidden="true"><use href="#orbit"/></svg>'+esc(modelTitle(message.model || "Ассистент"))+
    '</div><div class="body">'+
    markdown(message.content || "", state.current.id+":"+index)+"</div>";

  const images = Array.isArray(message.images) ? message.images : [];
  const description = message.imagePrompt || (images.length
    ? state.current.messages.slice(0,index).reverse().find(item=>item.role==="user")?.content
    : "");
  if (images.length && description) {
    html += '<details class="image-description"><summary>Описание запроса</summary>' +
      esc(description) + '</details>';
  }
  images.forEach((image,imageIndex) => {
    const url = safeURL(image);
    if (!url) return;
    html += '<div class="image-card">'+
      '<button class="preview-button" aria-label="Открыть изображение" aria-haspopup="dialog">'+
      '<img src="'+esc(url)+'" alt="'+esc(description || "Сгенерированное изображение")+'" '+
      'referrerpolicy="no-referrer" loading="lazy" '+
      'data-message="'+index+'" data-image="'+imageIndex+'"></button>'+
      '<div class="actions">'+
      '<button data-action="reference" data-i="'+index+'" data-image="'+imageIndex+
      '"'+(busy?" disabled":"")+'>В референсы</button>'+
      '<button data-action="download-image" data-i="'+index+
      '" data-image="'+imageIndex+'">Скачать</button>'+
      "</div></div>";
  });

  if (Array.isArray(message.sources) && message.sources.length) {
    const links = message.sources.map(item => {
      const url = safeURL(item?.url);
      if (!url.startsWith("https://") && !url.startsWith("http://")) return "";
      return '<li><a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+
        esc(item.title || url)+'</a></li>';
    }).join("");
    const query = message.searchQuery ? '<div dir="auto">'+esc(message.searchProvider || "Поиск")+
      ' · '+esc(message.searchQuery)+'</div>' : "";
    if (links) html += '<details class="web-sources"><summary>Источники поиска · '+
      message.sources.length+'</summary>'+query+'<ol>'+links+'</ol></details>';
  }
  if (busy && index === state.current.messages.length-1) {
    html += '<div class="typing">'+(
      message.kind==="image" ?
      "Создаётся изображение. Это может занять несколько минут…" :
      searching ? "Ищу в интернете…" : "Пишет…"
    )+"</div>";
  }

  if (message.error) html += '<div class="error">'+esc(message.error)+"</div>";
  if (message.stopped) {
    html += '<div class="warning">Ожидание остановлено. Запрос мог продолжить '+
      "выполнение на стороне провайдера; списание не исключено.</div>";
  }
  if (message.finish === "length") {
    html += '<div class="warning">Достигнут лимит ответа. Можно продолжить.</div>';
  }
  if (Array.isArray(message.warnings) && message.warnings.length) {
    html += '<div class="warning">'+esc(message.warnings.join("\n"))+"</div>";
  }

  let more = "";
  html += '<div class="actions reply-actions">';
  if (message.content) {
    html += '<button data-action="copy" data-i="'+index+'" aria-label="Копировать ответ" title="Копировать ответ"><svg class="icon" aria-hidden="true"><use href="#copy"/></svg></button>';
  }
  if (message.diagnosticId) {
    more += '<button data-action="diagnostic" data-i="'+index+
      '">Диагностика ответа</button>';
  }
  if (!busy && index === state.current.messages.length-1) {
    const retry = '<button data-action="regen">Повторить</button>';
    if (message.error || message.stopped) html += retry;
    else more += retry;
    more += '<button data-action="other">Другой моделью</button>';
    if (message.content && !images.length && message.kind !== "image" &&
        !currentModel()?.img) {
      const resume = '<button data-action="continue">Продолжить</button>';
      if (message.finish === "length" || message.error || message.stopped) html += resume;
      else more += resume;
    }
  }
  if (!busy && effortLabels.has(message.reasoningEffort)) {
    more += '<p class="reply-usage">Рассуждение · '+esc(effortLabels.get(message.reasoningEffort))+'</p>';
  }
  if (message.toolUsageNote && !busy) more += '<p class="reply-usage">Вызов поиска · '+esc(message.toolUsageNote)+'</p>';
  if (message.usageNote && !busy) more += '<p class="reply-usage">'+esc(message.usageNote)+'</p>';
  if (more) html += '<details class="reply-more"><summary aria-label="Ещё" title="Ещё">•••</summary><div class="actions">'+more+'</div></details>';
  html += "</div>";
  return html;
}

function render(scroll=true) {
  if (!state.current) return;
  const oldPosition = log.scrollTop;
  codeStore.clear();
  messagesElement.innerHTML = "";

  const start = !state.current.messages.length;
  if (start !== workspace.classList.contains("start")) {
    workspace.classList.toggle("start", start);
    resizeInput();
  }
  if (!state.current.messages.length) {
    workspace.scrollTop = 0;
    messagesElement.innerHTML = '<div class="empty">Чем могу помочь?</div>';
  }

  state.current.messages.forEach((message,index) => {
    const element = document.createElement("div");
    element.className = "message " + message.role;
    element.innerHTML = messageHTML(message,index);
    messagesElement.appendChild(element);
  });

  log.scrollTop = scroll ? log.scrollHeight : oldPosition;
  updateScrollButton();
}

function updateScrollButton() {
  $("#toBottom").hidden = workspace.classList.contains("start") ||
    log.scrollHeight - log.clientHeight - log.scrollTop < 120;
}
log.addEventListener("scroll", updateScrollButton);
const logResize = new ResizeObserver(updateScrollButton);
logResize.observe(log);
logResize.observe(messagesElement);
$("#toBottom").onclick = () => {
  log.scrollTop = log.scrollHeight;
  if (!touchKeyboard.matches && !input.disabled) input.focus({preventScroll:true});
};

function schedulePaint() {
  if (paintTimer) return;
  paintTimer = setTimeout(() => {
    paintTimer = null;
    const nearBottom = log.scrollHeight-log.scrollTop-log.clientHeight < 120;
    const index = state.current.messages.length-1;
    const element = messagesElement.lastElementChild;
    if (!element || !busy) return;
    for (const block of element.querySelectorAll("[data-code]")) codeStore.delete(block.dataset.code);
    element.innerHTML = messageHTML(state.current.messages[index], index);
    if (nearBottom) log.scrollTop = log.scrollHeight;
  },100);
}

function renderSidebar() {
  const list = $("#chatList");
  list.innerHTML = "";
  const query = $("#chatSearch").value.trim().toLocaleLowerCase("ru");
  $(".chat-search").hidden = !state.chats.length;
  for (const chat of state.chats) {
    if (query && !(chat.title || "Новый чат").toLocaleLowerCase("ru").includes(query)) continue;
    const row = document.createElement("div");
    row.className = "chat-row" + (chat.id===state.current?.id ? " active":"");
    row.dataset.id = chat.id;
    row.innerHTML =
      '<button class="chat-title" data-side="open" title="'+esc(chat.title || "Новый чат")+'"'+
      (chat.id === state.current?.id ? ' aria-current="true"' : '')+'>'+esc(chat.title || "Новый чат")+
      '</button><details class="chat-more"><summary aria-label="Действия с чатом" title="Действия с чатом">•••</summary>'+
      '<div><button data-side="rename">Переименовать</button>'+
      '<button data-side="delete">Удалить</button></div></details>';
    list.appendChild(row);
  }
  if (!list.children.length) {
    const empty = document.createElement("p");
    empty.className = "history-empty";
    empty.textContent = state.chats.length ? "Чаты не найдены" : "Здесь появятся ваши беседы";
    list.appendChild(empty);
  }
}

// Когда меню раскрывается у нижнего края, его действия должны быть видны сразу.
document.addEventListener("toggle", event => {
  const details = event.target;
  if (details.open && details.matches(".chat-more, .reply-more")) {
    details.lastElementChild.scrollIntoView({block:"nearest"});
  }
}, true);

function imageHistoryMode() {
  return state.current?.imageContext || state.settings.imageContext;
}

function renderHeader() {
  const model = currentModel();
  const image = Boolean(model?.img);
  const title = model ? modelTitle(model.name || model.id) : state.current?.model || "Выбрать модель";
  $("#modelName").textContent = title;
  $("#imageModelIcon").toggleAttribute("hidden", !image);
  const status = modelStatus(model);
  const indicator = $("#currentModelStatus");
  indicator.hidden = !state.current?.model || !state.models.length;
  indicator.dataset.status = status;
  indicator.textContent = noAccess(model) ? "Нет доступа" :
    ["operational", "unknown", "idle", "skipped"].includes(status) ? "" : statusLabels[status];
  indicator.classList.toggle("no-access", noAccess(model));
  const detail = indicator.hidden ? "" : " · " + statusDescription(model, status);
  $("#modelButton").setAttribute("aria-label", (image ? "Изображения" : "Модель чата") + " · " + title + detail);
  $("#modelButton").title = (model?.id || title) + detail;
  $("#contextControl").toggleAttribute("hidden", !image);
  $("#textModes").hidden = image;
  $("#webMode").value = $("#webMode").dataset.mode = state.settings.webMode;
  $("#reasoningEffort").value = $("#reasoningEffort").dataset.mode = reasoningFor(model);
  updateModeLabels();
  $("#reasoningEffort").disabled = busy || !model;
  $("#useImageHistory").checked = imageHistoryMode() === "history";
  input.placeholder = image ? "Опишите изображение…" : "Напишите сообщение…";
  const action = image ? "Создать изображение" : "Отправить";
  $("#sendButton").setAttribute("aria-label", action);
  $("#sendButton").title = action;
}

function updateModeLabels() {
  const web = $("#webMode"), effort = $("#reasoningEffort");
  const search = web.selectedOptions[0].text, level = effort.selectedOptions[0].text;
  $("#webLabel").textContent = web.value === "auto" ? "Поиск" : search;
  $("#effortLabel").textContent = effort.value === "auto" ? "Рассуждение" : level;
  web.title = "Поиск в сети · " + search + ". В режиме «Авто» модель может запросить поиск сама.";
  effort.title = "Рассуждение · " + level + ". Высокие уровни могут увеличить расход токенов.";
}

function setBusy(value) {
  busy = value;
  $("#sendButton").hidden = value;
  $("#stopButton").hidden = !value;
  $("#newButton").disabled = $("#newShortcut").disabled = value;
  $("#modelButton").disabled = value;
  $("#settingsButton").disabled = value;
  $("#useImageHistory").disabled = value;
  $("#webMode").disabled = value;
  $("#reasoningEffort").disabled = value;
  $("#attachButton").disabled = value || fileBusy;
  input.disabled = value;
  renderPending();
  document.title = value ? "Генерация — Мой чат" : "Мой чат";
}


/* Выбор моделей */

$("#modelButton").onclick = () => openModels();

let catalogLoading = false;
let catalogError = "";
let modelOpener = null;
const expandedModels = new Set();
const modelList = $("#modelList");
const providerList = $("#providerList");
const providerSelect = $("#modelProvider");
const catalogFilters = $("#catalogFilters");
const modelSearch = $("#modelSearch");

function openModels(mode="select", opener=$("#modelButton")) {
  if (busy || fileBusy || !state.current) return;
  modelMode = mode;
  modelChat = state.current.id;
  openSequence++;
  modelOpener = opener;
  $("#modelsTitle").textContent = mode==="regen" ? "Повторить другой моделью" : "Выбор модели";
  setCatalogFilters(false);
  $("#modelsModal").hidden = false;
  resetCatalog();
  $("#modelsModal .card").scrollTop = 0;
  (touchKeyboard.matches ? $("#modelsModal [data-close]") : modelSearch).focus();
}

const modelCollator = new Intl.Collator("ru", {
  numeric:true,
  sensitivity:"base"
});

const providerNames = {
  anthropic:"Anthropic",
  baai:"BAAI",
  bytedance:"ByteDance",
  deepseek:"DeepSeek",
  google:"Google",
  minimax:"MiniMax",
  mistralai:"Mistral AI",
  moonshotai:"Moonshot AI",
  novelai:"NovelAI",
  openai:"OpenAI",
  perplexity:"Perplexity",
  qwen:"Qwen",
  thinkingmachines:"Thinking Machines",
  typesafe:"Typesafe",
  "x-ai":"xAI",
  xiaomi:"Xiaomi",
  "z-ai":"Z.ai"
};

function providerTitle(id) {
  return Object.hasOwn(providerNames, id) ? providerNames[id] : id;
}

const quotaFormat = new Intl.NumberFormat("ru-RU", {maximumSignificantDigits: 12});

function modelPrice(model) {
  if (model.id === "rplab/preset") return "По пресету";
  if (!Number.isFinite(model.mult)) return "Нет цены";
  return (state.catalogStale ? "≈ " : "") + "×" + quotaFormat.format(model.mult);
}

function modelVersionParts(model) {
  const name = model.base || model.id.split("/").pop().split("@")[0];
  const match = name.match(/^(.*?)(\d+(?:\.\d+)*)(.*)$/);

  return match ? {
    family:match[1],
    version:match[2].split(".").map(Number),
    suffix:match[3]
  } : {
    family:name,
    version:[],
    suffix:""
  };
}

function compareModelVersions(a, b) {
  const left = modelVersionParts(a);
  const right = modelVersionParts(b);

  let result = modelCollator.compare(left.family, right.family);
  if (result) return result;

  for (let index=0; index<Math.max(
    left.version.length, right.version.length
  ); index++) {
    result = (right.version[index] || 0) - (left.version[index] || 0);
    if (result) return result;
  }

  result = modelCollator.compare(left.suffix, right.suffix);
  if (result) return result;

  // Базовая модель идёт перед её маршрутными вариантами.
  result = Number(Boolean(a.variant)) - Number(Boolean(b.variant));
  return result || modelCollator.compare(a.variant || "", b.variant || "") ||
    modelCollator.compare(a.id, b.id);
}

function resetModelFilters() {
  $("#modelTierFilter").value = "all";
  $("#modelSort").value = "version";
  $("#modelVariants").value = "group";
  $("#modelStatusFilter").value = "all";
}

function setCatalogFilters(open) {
  catalogFilters.setAttribute("aria-expanded", String(open));
  $("#modelFilters").hidden = !open;
}
catalogFilters.onclick = () => setCatalogFilters($("#modelFilters").hidden);

function resetCatalog(type="all") {
  modelType = type;
  updateCatalogOptions();
  modelSearch.value = "";
  providerSelect.value = "";
  providerList.scrollTop = 0;
  resetModelFilters();
  expandedModels.clear();
  renderModelList();
}

function modelTier(model) {
  const tier = model.plan || model.tier;
  return tier && tier !== "Unknown" ? tier : "";
}

function catalogModels() {
  return modelType === "monitor" ? state.models.concat(state.otherModels) : state.models;
}

function updateCatalogOptions() {
  const tiers = [...new Set(catalogModels().map(modelTier).filter(Boolean))];
  const select = $("#modelTierFilter");
  const old = select.value;
  select.replaceChildren(new Option("Все тарифы", "all"), ...tiers.map(tier => new Option(tier, tier)));
  if (tiers.includes(old)) select.value = old;
  select.disabled = !tiers.length;
}

// Один фильтр для боковой панели и компактного списка на телефоне.
function renderProviders(models) {
  const active = providerSelect.value;
  const counts = new Map();
  for (const model of models) counts.set(model.provider, (counts.get(model.provider) || 0) + 1);
  const ids = [...new Set(catalogModels().map(model => model.provider))]
    .sort((a,b) => modelCollator.compare(providerTitle(a), providerTitle(b)));
  const options = [new Option("Все поставщики", "")];
  const buttons = document.createDocumentFragment();
  const focused = providerList.contains(document.activeElement);
  const previous = focused || active ? providerList.scrollTop : 0;
  for (const id of ["", ...ids]) {
    const count = id ? counts.get(id) || 0 : models.length;
    if (!count && id && id !== active) continue;
    const title = id ? providerTitle(id) : "Все поставщики";
    if (id) options.push(new Option(title, id));
    const button = document.createElement("button");
    button.value = id;
    button.setAttribute("aria-pressed", String(id === active));
    button.innerHTML = "<span>" + esc(title) + "</span><small>" + count + "</small>";
    buttons.append(button);
  }
  providerSelect.replaceChildren(...options);
  providerSelect.value = ids.includes(active) ? active : "";
  providerList.replaceChildren(buttons);
  providerList.scrollTop = previous;
  if (focused) providerList.querySelector('[aria-pressed="true"]')?.focus();
}

function compareByCost(a,b,descending) {
  const knownA = Number.isFinite(a.mult), knownB = Number.isFinite(b.mult);
  if (knownA !== knownB) return knownA ? -1 : 1;
  return knownA ? (descending ? b.mult - a.mult : a.mult - b.mult) : 0;
}

function matchingModels() {
  const words = modelSearch.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const tier = $("#modelTierFilter").value;
  const variants = $("#modelVariants").value;
  const sort = $("#modelSort").value;
  const statusFilter = $("#modelStatusFilter").disabled ? "all" : $("#modelStatusFilter").value;
  const favorites = new Set(state.settings.favorites);
  const matches = catalogModels().filter(model => {
    if (modelType === "favorites" && !favorites.has(model.id)) return false;
    if ((modelType === "chat" && model.img) || (modelType === "images" && !model.img)) return false;
    if (tier !== "all" && modelTier(model) !== tier) return false;
    if (variants === "base" && model.variant) return false;
    const status = modelStatus(model);
    if (statusFilter === "hideUnavailable") {
      if (noAccess(model) || status === "outage") return false;
    } else if (statusFilter === "unavailable") {
      if (!noAccess(model)) return false;
    } else if (statusFilter !== "all" && statusFilter !== status) return false;
    const searchable = [model.id, modelTitle(model.name || model.id), providerTitle(model.provider),
      modelTier(model), model.type, modelKinds[model.type]].join(" ").toLowerCase();
    return words.every(word => searchable.includes(word));
  });
  renderProviders(matches);
  const result = providerSelect.value ? matches.filter(m => m.provider === providerSelect.value) : matches;
  const grouped = variants === "group" && sort === "version" && modelType !== "favorites" && modelType !== "monitor" &&
    ["all", "hideUnavailable"].includes(statusFilter);
  const pin = !words.length && sort === "version" && modelType !== "favorites";
  const priority = model => {
    if (modelType === "monitor") return sort === "version" ?
      {outage:0, degraded:1, operational:2}[modelStatus(model)] ?? 3 : 0;
    if (pin && model.id === state.current?.model) return 0;
    if (pin && favorites.has(model.id)) return 1;
    return noAccess(model) || modelStatus(model) === "outage" ? 3 : 2;
  };
  result.sort((a,b) => {
    if (sort === "costAsc" || sort === "costDesc") {
      const diff = compareByCost(a, b, sort === "costDesc");
      if (diff) return diff;
    }
    if (sort !== "version") return modelCollator.compare(a.name || a.id, b.name || b.id);
    return priority(a) - priority(b) || modelCollator.compare(providerTitle(a.provider), providerTitle(b.provider)) ||
      compareModelVersions(a,b);
  });

  // Вариант без основной записи, в том числе после фильтрации, всегда остаётся доступен.
  const parents = new Map();
  if (grouped) {
    for (const model of result) {
      if (!model.variant && !noAccess(model) && modelStatus(model) !== "outage") parents.set(model.id, model);
    }
  }
  const children = new Map();
  const rows = [];
  for (const model of result) {
    const parent = model.variant && parents.get(model.id.split("@")[0]);
    if (parent && parent.img === model.img && model.id !== state.current?.model && !favorites.has(model.id)) {
      if (!children.has(parent.id)) children.set(parent.id, []);
      children.get(parent.id).push(model);
    } else rows.push(model);
  }
  return {rows, children, count:result.length};
}

function updateStar(button, model) {
  const saved = state.settings.favorites.includes(model.id);
  button.title = saved ? "Убрать из избранного" : "Добавить в избранное";
  button.setAttribute("aria-pressed", String(saved));
  button.setAttribute("aria-label", button.title + " · " + model.id);
}

const modelKinds = {Chat:"Текст", Images:"Изображения", Video:"Видео", Audio:"Аудио",
  Embeddings:"Эмбеддинги", "System One":"System One", Other:"Только мониторинг"};

function healthSummary(model) {
  const health = model.health;
  if (!health || state.catalogOffline) return "Статистика недоступна";
  if (health.status === "skipped" && !health.requests) return "";
  if (!health.requests) return "За сутки запросов нет";
  const percent = value => value.toLocaleString("ru-RU", {style:"percent", maximumFractionDigits:2});
  const availability = health.availability == null ? "" : "Доступность " + percent(health.availability) + " · ";
  return (state.approximate ? "≈ " : "") + availability +
    percent(1 - health.errors / health.requests) + " успешных запросов · Ошибок " +
    health.errors.toLocaleString("ru-RU") + " из " + health.requests.toLocaleString("ru-RU") +
    " · " + health.latency_ms.toLocaleString("ru-RU") + " мс";
}

function createModelRow(model, child=false) {
  const selected = model.id === state.current?.model;
  const row = document.createElement("div");
  row.className = "model-row" + (selected ? " selected" : "") + (child ? " variant-row" : "");
  row.dataset.id = model.id;
  const status = modelStatus(model);
  const detail = statusDescription(model, status);
  const badge = '<span class="model-status" data-status="' + esc(status) + '">' +
    esc(statusLabels[status]) + '</span>' + (noAccess(model) ? ' · Нет доступа' : '');
  if (modelType === "monitor") {
    row.classList.add("monitor-row");
    row.title = detail;
    const summary = healthSummary(model);
    row.innerHTML = '<div class="model-info"><strong>' + esc(model.id) + '</strong><small>' +
      esc(modelKinds[model.type]) + badge + '</small>' +
      (summary ? '<small>' + esc(summary) + '</small>' : '') + '</div>';
    return row;
  }
  const pick = document.createElement("button");
  pick.className = "model-pick";
  pick.setAttribute("aria-pressed", String(selected));
  const type = model.img ? "Изображения" : "Текст";
  const icon = selected ? "check" : model.img ? "picture" : "chat";
  const title = modelTitle(model.name || model.id);
  const description = [providerTitle(model.provider), modelTier(model)].filter(Boolean).join(" · ");
  const price = modelPrice(model);
  pick.title = model.id + " · " + detail;
  pick.setAttribute("aria-label", [title, type, description, price, detail].filter(Boolean).join(", "));
  pick.innerHTML =
    '<svg class="icon kind-icon kind-' + icon + '" aria-hidden="true"><use href="#' + icon + '"/></svg>' +
    '<span class="model-info"><strong>' + esc(title) + '</strong><small>' +
    esc(selected && model.img ? type + " · " + description : description) +
    badge + '</small></span>' +
    '<span class="model-price" title="Множитель расхода квоты">' + esc(price) + '</span>';
  const star = document.createElement("button");
  star.className = "star icon-button";
  star.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#favorite"/></svg>';
  updateStar(star, model);
  row.append(pick, star);
  return row;
}

function createModelGroup(model, variants) {
  const row = createModelRow(model);
  if (!variants?.length) return row;
  const group = document.createElement("div");
  group.className = "model-group";
  const toggle = document.createElement("button");
  toggle.className = "variant-toggle";
  toggle.title = "Варианты модели";
  toggle.setAttribute("aria-label", "Варианты " + modelTitle(model.id) + " · " + variants.length);
  toggle.setAttribute("aria-expanded", String(expandedModels.has(model.id)));
  toggle.innerHTML = '<span class="variant-hint">Ещё </span><span class="variant-plus">+</span>' +
    variants.length + '<svg class="icon" aria-hidden="true"><use href="#chevron"/></svg>';
  row.insertBefore(toggle, row.lastElementChild);
  const nested = document.createElement("div");
  nested.hidden = !expandedModels.has(model.id);
  for (const variant of variants) nested.append(createModelRow(variant, true));
  toggle.onclick = () => {
    nested.hidden = !nested.hidden;
    toggle.setAttribute("aria-expanded", String(!nested.hidden));
    if (nested.hidden) expandedModels.delete(model.id);
    else {
      expandedModels.add(model.id);
      group.scrollIntoView({block:"nearest"});
    }
  };
  group.append(row, nested);
  return group;
}

function catalogMessage(title, text, action, callback) {
  const box = document.createElement("div");
  box.className = "catalog-empty";
  box.innerHTML = "<strong>" + esc(title) + "</strong>" + (text ? "<p>" + esc(text) + "</p>" : "");
  if (action) {
    const button = document.createElement("button");
    button.textContent = action;
    button.onclick = callback;
    box.append(button);
  }
  modelList.append(box);
}

function renderModelList() {
  const monitor = modelType === "monitor";
  renderCatalogStatus();
  modelList.tabIndex = monitor ? 0 : -1;
  $("#healthTime").hidden = !monitor;
  $("#quotaSort").hidden = monitor;
  $("#modelSort").options[0].textContent = monitor ? "Сначала со сбоями" : "По версиям";
  $("#modelVariants").options[0].textContent = monitor ? "Все варианты" : "Сгруппировать";
  $("#modelVariants").options[1].hidden = monitor && $("#modelVariants").value !== "all";
  for (const button of document.querySelectorAll("[data-model-type]")) {
    button.setAttribute("aria-pressed", String(button.dataset.modelType === modelType));
  }
  const sort = $("#modelSort").value;
  const filters = [$("#modelTierFilter").value !== "all", sort !== "version",
    $("#modelVariants").value !== "group", !$("#modelStatusFilter").disabled && $("#modelStatusFilter").value !== "all"].filter(Boolean).length;
  $("#filterCount").hidden = !filters;
  $("#filterCount").textContent = filters;
  catalogFilters.setAttribute("aria-label", "Фильтры и сортировка" + (filters ? " · Активно " + filters : ""));
  $("#resetFilters").disabled = !filters;
  $("#quotaSort span").textContent = sort === "costAsc" ? "↑" : sort === "costDesc" ? "↓" : "↕";
  const nextSort = sort === "costAsc" ? "Сначала дороже" : sort === "costDesc" ? "По версиям" : "Сначала дешевле";
  $("#quotaSort").title = "Расход квоты · " + nextSort;
  $("#quotaSort").setAttribute("aria-label", $("#quotaSort").title);
  $("#quotaSort").setAttribute("aria-pressed", String(sort === "costAsc" || sort === "costDesc"));
  const {rows, children, count} = matchingModels();
  modelList.replaceChildren();
  modelList.scrollTop = 0;
  $("#modelCount").textContent = (monitor ? "Модели и варианты · " : "Моделей · ") + count;
  if (!state.models.length) {
    $("#modelCount").textContent = catalogLoading ? "Загрузка…" : "Нет моделей";
    if (catalogLoading) return catalogMessage("Загружаем модели…");
    return catalogMessage("Каталог недоступен", catalogError || "Сервер не вернул список моделей.",
      "Повторить", () => {
        (touchKeyboard.matches ? $("#modelsModal [data-close]") : modelSearch).focus();
        loadModels().catch(showCatalogError);
      });
  }
  if (!count) {
    const noFavorites = modelType === "favorites" && !state.settings.favorites.length;
    return catalogMessage(noFavorites ? "Избранное пока пусто" : "Модели не найдены",
      noFavorites ? "Нажмите звезду рядом с нужной моделью." : "Измените запрос или уберите фильтры.",
      noFavorites ? "Все модели" : "Сбросить поиск и фильтры", () => {
        resetCatalog(monitor ? "monitor" : "all");
        (touchKeyboard.matches ? $('[data-model-type][aria-pressed="true"]') : modelSearch).focus();
      });
  }
  const fragment = document.createDocumentFragment();
  for (const model of rows) fragment.append(createModelGroup(model, children.get(model.id)));
  modelList.append(fragment);
}

async function selectModel(model) {
  if (busy || fileBusy || state.current?.id !== modelChat) return;
  const changed = model.id !== state.current.model;
  state.current.model = state.settings.model = model.id;
  saveSettings();
  renderHeader();
  closeModal("modelsModal");
  if (modelMode === "regen") return send("regen");
  if (!touchKeyboard.matches) input.focus({preventScroll:true});
  if (!changed) return;
  render(false);
  try { await saveChat(); } catch(error) { notice(error.message); }
}

modelList.addEventListener("click", event => {
  const button = event.target.closest(".model-pick, .star");
  if (!button) return;
  const id = button.closest(".model-row").dataset.id;
  const model = state.models.find(item => item.id === id);
  if (!model) return;
  if (button.classList.contains("model-pick")) return selectModel(model);
  const favorites = state.settings.favorites;
  const remove = favorites.includes(id);
  state.settings.favorites = remove ? favorites.filter(item => item !== id) : [...favorites, id];
  saveSettings();
  // При добавлении не перемещаем строку под указателем.
  if (modelType !== "favorites") return updateStar(button, model);
  const stars = [...modelList.querySelectorAll(".star")];
  const index = stars.indexOf(button);
  const scroll = modelList.scrollTop;
  renderModelList();
  modelList.scrollTop = scroll;
  const remaining = modelList.querySelectorAll(".star");
  (remaining[Math.min(index, remaining.length - 1)] || $('[data-model-type="favorites"]')).focus();
});

providerList.onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  providerSelect.value = button.value;
  renderModelList();
};

modelSearch.oninput = renderModelList;
for (const id of ["modelTierFilter", "modelSort", "modelVariants", "modelStatusFilter", "modelProvider"]) {
  $("#" + id).onchange = renderModelList;
}
$("#resetFilters").onclick = () => {
  resetModelFilters();
  renderModelList();
  setCatalogFilters(false);
  catalogFilters.focus();
};
$("#quotaSort").onclick = () => {
  const select = $("#modelSort");
  select.value = {costAsc:"costDesc", costDesc:"version"}[select.value] || "costAsc";
  renderModelList();
};

$("#modelsModal").addEventListener("keydown", event => {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape" && !$("#modelFilters").hidden) {
    event.preventDefault();
    event.stopPropagation();
    setCatalogFilters(false);
    catalogFilters.focus();
    return;
  }
  const target = event.target;
  if (target !== modelSearch && !target.matches(".model-pick")) return;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const picks = [...modelList.querySelectorAll(".model-pick")].filter(item => !item.closest("[hidden]"));
  if (!picks.length) return;
  event.preventDefault();
  const direction = event.key === "ArrowDown" ? 1 : -1;
  const index = target === modelSearch && direction < 0 ? picks.length - 1 : picks.indexOf(target) + direction;
  (picks[index] || modelSearch).focus();
});


/* Настройки */

function fillSettings() {
  const select = $("#personaSelect");
  select.innerHTML = "";
  for (const item of state.settings.personas) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.name;
    select.appendChild(option);
  }

  select.value = persona().id;
  $("#personaName").value = persona().name;
  $("#personaPrompt").value = persona().prompt || "";
  $("#aboutInput").value = state.settings.about || "";
  $("#formatHint").checked = !!state.settings.hint;
  $("#autoTemperature").checked = state.settings.temp==null;
  $("#temperature").disabled = state.settings.temp==null;
  $("#temperature").value = state.settings.temp==null ? 1:state.settings.temp;
  $("#temperatureValue").textContent =
    state.settings.temp==null ? "по умолчанию":state.settings.temp;
  $("#imageContext").value = state.settings.imageContext;
  $("#textHistory").value = state.settings.textHistory;
}

function systemPrompt() {
  return [
    persona().prompt,
    state.settings.about ? "Информация о пользователе:\n"+state.settings.about:"",
    state.settings.hint ? formatHint:""
  ].filter(Boolean).join("\n\n");
}


/* Вложения: сохраняем исходный формат и альфа-канал. */

function pendingUsage(items = pending) {
  return items.reduce((result, item) => {
    result.count += Number(item.fileCount ?? 1);
    result.source += Number(item.size ?? 0);
    result.expanded += Number(item.expandedSize ?? item.size ?? 0);
    return result;
  }, {count:0, source:0, expanded:0});
}

function attachmentDetails(attachment) {
  const lines = [
    attachment.name || "Файл"
  ];

  if (attachment.type === "upload") {
    lines.push(
      "Размер: " +
      (attachment.size / 1024 / 1024).toFixed(2) +
      " МиБ"
    );
    lines.push(
      "Поддерживаемых файлов: " + attachment.readableCount
    );

    for (const file of attachment.files || []) {
      lines.push(file.kind + ": " + file.name);
    }

    if (attachment.skipped?.length) {
      lines.push(
        "",
        "Не передаются модели:",
        ...attachment.skipped
      );
    }
  }

  return lines.join("\n");
}

async function addFiles(files) {
  if (busy || fileBusy) return;

  files = Array.from(files);
  if (!files.length) return;

  const initial = pendingUsage();

  // Это предварительная проверка.
  // Содержимое ZIP станет известно после его локальной обработки.
  if (initial.count + files.length > MAX_ATTACHMENTS) {
    return notice(
      "Не более 500 файлов в сообщении, включая содержимое ZIP."
    );
  }

  const selectedBytes = files.reduce(
    (sum, file) => sum + file.size, 0
  );

  if (initial.source + selectedBytes > MAX_UPLOAD_BYTES) {
    return notice(
      "Суммарный размер выбранных вложений превышает 100 МиБ."
    );
  }

  fileBusy = true;
  $("#attachButton").disabled = true;
  renderPending();

  const errors = [];
  const warnings = [];
  let added = 0;

  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];

      notice(
        "Локальная загрузка " + (index + 1) + "/" +
        files.length + ": " + file.name
      );

      try {
        const before = pendingUsage();

        if (before.count >= MAX_ATTACHMENTS) {
          throw new Error("Достигнут предел 500 файлов");
        }

        if (before.source + file.size > MAX_UPLOAD_BYTES) {
          throw new Error(
            "Суммарный размер вложений больше 100 МиБ"
          );
        }

        const attachment = await api("/api/uploads", {
          method:"POST",
          headers:{
            "Content-Type":"application/octet-stream",
            "X-File-Name":encodeURIComponent(file.name)
          },
          body:file
        });

        if (
          attachment.type !== "upload" ||
          !/^[a-f0-9]{32}$/.test(attachment.id)
        ) {
          throw new Error("Сервер вернул неверное описание вложения");
        }

        const usage = pendingUsage([...pending, attachment]);

        if (usage.count > MAX_ATTACHMENTS) {
          throw new Error(
            "С учётом ZIP в сообщении получится больше 500 файлов. " +
            "Архив сохранён локально, но не добавлен к сообщению."
          );
        }

        if (
          usage.source > MAX_UPLOAD_BYTES ||
          usage.expanded > MAX_EXPANDED_BYTES
        ) {
          throw new Error(
            "Общий исходный или распакованный объём больше 100 МиБ. " +
            "Файл сохранён локально, но не добавлен к сообщению."
          );
        }

        pending.push(attachment);
        added++;
        renderPending();

        const sensitiveFiles = (attachment.files || []).filter(item => {
          const name = String(item.name || "").split(/[\\/]/).pop();
          return /^(?:\.env(?:\..*)?|\.npmrc|\.gitconfig)$/i.test(name);
        });

        if (sensitiveFiles.length) {
          warnings.push(
            "Проверьте секреты перед отправкой: " +
            sensitiveFiles.map(item=>item.name).join(", ") +
            ". Эти файлы могут содержать токены и пароли."
          );
        }

        if (attachment.skipped?.length) {
          warnings.push(
            file.name + ": пропущено файлов — " +
            attachment.skipped.length +
            ". Полный список — при наведении на вложение."
          );
        }
      } catch (error) {
        errors.push(file.name + ": " + error.message);
      }
    }
  } finally {
    fileBusy = false;
    $("#attachButton").disabled = busy;
    renderPending();
  }

  notice([
    added ? "Прикреплено: " + added : "",
    ...warnings,
    ...errors
  ].filter(Boolean).join("\n"));
}
function addReference(url) {
  if (busy || fileBusy) return;
  url = safeURL(url);
  if (!url) return notice("Неверный адрес изображения");
  if (pending.some(item=>item.type==="image"&&item.url===url)) {
    return notice("Это изображение уже добавлено");
  }
    if (pendingUsage().count >= MAX_ATTACHMENTS) {
    return notice(
      "Не более 500 файлов в сообщении, включая содержимое ZIP."
    );
  }

  pending.push({
    type:"image",
    name:"Референс "+(pending.filter(item=>item.type==="image").length+1),
    url
  });
  renderPending();
  notice("Референс добавлен к следующему сообщению.");
  input.focus();
}

function renderPending() {
  const container = $("#pending");
  container.innerHTML = "";
  updateSendButton();

  pending.forEach((attachment, index) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.title = attachmentDetails(attachment);

    const preview = safeURL(
      attachment.type === "image"
        ? attachment.url
        : attachment.preview
    );

    if (preview) {
      const image = document.createElement("img");
      image.src = preview;
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      chip.appendChild(image);
    }

    let label = attachment.name || "Файл";

    if (attachment.archive) {
      label += " · ZIP · " +
        attachment.readableCount + " поддерживаемых";

      if (attachment.skipped?.length) {
        label += " · пропущено " + attachment.skipped.length;
      }
    }

    chip.appendChild(document.createTextNode(label));

    const remove = document.createElement("button");
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Убрать " + label);
    remove.disabled = busy || fileBusy;

    remove.onclick = () => {
      if (busy || fileBusy) return;
      pending.splice(index, 1);
      renderPending();
    };

    chip.appendChild(remove);
    container.appendChild(chip);
  });
}



async function send(mode="new") {
  if (busy || fileBusy || !state.current) return;
  const chat = state.current;
  const model = currentModel();
  if (!model) return notice("Выберите модель");

  const last = chat.messages[chat.messages.length-1];
  if (mode==="regen" && (!last || last.role!=="assistant")) return;
  if (mode==="continue" && (
      !last || last.role!=="assistant" || !last.content ||
      model.img || last.kind==="image" || (last.images || []).length
  )) return;
  if (mode!=="new" && !chat.messages.some(item => item.role==="user")) {
    return notice("В этом чате нет исходного запроса. Напишите новое сообщение.");
  }

  if (mode==="regen" && model.img) {
    if (!confirm(
      "Выполнить новую платную генерацию? Предыдущий запрос мог быть оплачен."
    )) return;
  }

  const beforeMessages = chat.messages.slice();
  const beforeTitle = chat.title;
  const draft = input.value;
  const draftAttachments = pending;
  const continuing = mode==="continue";
  let previousAnswer = null;

  if (mode==="new") {
    const text = input.value.trim();
    if (model.img && !text && !pending.length) {
      input.focus();
      return notice("Введите описание изображения.");
    }
    if (!text && !pending.length) return;
    chat.messages.push({role:"user",content:text,atts:pending});
    pending = [];
    input.value = "";
    resizeInput();
    renderPending();
  } else if (mode==="regen") {
    previousAnswer = chat.messages.pop();
  }

  if (!chat.title) {
    const firstUser = chat.messages.find(item=>item.role==="user");
    chat.title = (
      firstUser?.content || firstUser?.atts?.[0]?.name || "Новый чат"
    ).replace(/\s+/g," ").slice(0,60);
  }

  const previousContinuation = continuing
    ? JSON.parse(JSON.stringify(last)) : null;
  const answer = continuing ? last : {
    role:"assistant",
    content:"",
    model:model.id,
    kind:model.img ? "image":"text"
  };
  const originalContent = answer.content || "";

  let apiMessages;
  // Шлюзу нужен исходный запрос пользователя без ответов прежних попыток.
  let sourceMessages = chat.messages;
  if (mode !== "new") {
    let end = sourceMessages.length;
    while (end && sourceMessages[end-1].role === "assistant") end--;
    sourceMessages = sourceMessages.slice(0, end);
  }

  if (model.img) {
    const user = [...sourceMessages].reverse().find(item=>item.role==="user");
    if (!user) return notice("Нет пользовательского запроса");
    answer.imagePrompt = user.content || "";
    answer.imageContext = imageHistoryMode();
    apiMessages = answer.imageContext === "history"
      ? buildHistory(sourceMessages, state.models, true) : [toAPI(user)];
  } else {
    const limit = {recent:12, current:1}[state.settings.textHistory];
    apiMessages = buildHistory(sourceMessages, state.models, false, limit);
  }

  if (continuing) {
    apiMessages.push({role:"assistant",content:originalContent});
    apiMessages.push({
      role:"user",
      content:"Продолжи предыдущий ответ с места обрыва без повторения. "+
        "Если оборван код, продолжай его без новой открывающей Markdown-ограды."
    });
  } else {
    chat.messages.push(answer);
  }

  if (!model.img) {
    const system = systemPrompt();
    if (system) apiMessages.unshift({role:"system",content:system});
  }

  delete answer.error;
  delete answer.stopped;
  delete answer.finish;
  delete answer.diagnosticId;
  delete answer.warnings;
  delete answer.usageNote;
  delete answer.toolUsageNote;

  const body = {model:model.id,messages:apiMessages};
  if (!model.img) {
    body.web_search = continuing ? "off" : state.settings.webMode;
    if (state.settings.temp!=null) body.temperature = state.settings.temp;
    answer.reasoningEffort = reasoningFor(model);
    if (answer.reasoningEffort !== "auto") body.reasoning_effort = answer.reasoningEffort;
  }

  const encodedBody = JSON.stringify(body);
  const requestSize = new Blob([encodedBody]).size;

  if (requestSize>95*1024*1024) {
    if (continuing) Object.assign(last,previousContinuation);
    chat.messages = beforeMessages;
    chat.title = beforeTitle;
    if (mode==="new") {
      input.value = draft;
      pending = draftAttachments;
      resizeInput();
      renderPending();
    }
    render();
    return notice("Запрос больше 95 МБ. Уменьшите число вложений или объём истории.");
  }

  setBusy(true);
  render();
  notice("");
  controller = new AbortController();

  let received = false;
  let started = false;
  let beforeSaveFailed = false;
  let finalNotice = "";

  try {
    try {
      await saveChat(chat);
    } catch(error) {
      beforeSaveFailed = true;
      throw new Error(
        "Чат не удалось сохранить. API-запрос не отправлялся: "+error.message
      );
    }

    if (controller.signal.aborted) {
      const error = new Error("Остановлено до отправки");
      error.name = "AbortError";
      throw error;
    }

    started = true;
    const response = await fetch("/api/chat", {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:encodedBody,
      signal:controller.signal
    });

    if (!response.ok) {
      const raw = await response.text();
      let data;
      try { data=JSON.parse(raw); } catch (_) {}
      const error = new Error(
        data?.error?.message || raw.slice(0,1800) || "HTTP "+response.status
      );
      error.diagnosticId = data?.error?.diagnostic_id || null;
      throw error;
    }

    if (model.img) {
      const data = await response.json();
      if (data.error) {
        const error = new Error(data.error.message || "Ошибка API");
        error.diagnosticId = data.error.diagnostic_id;
        throw error;
      }

      answer.images = (
        Array.isArray(data.images) ? data.images:[]
      ).map(safeURL).filter(Boolean);
      answer.content = typeof data.content==="string" ? data.content:"";
      answer.diagnosticId = data.diagnostic_id || null;
      answer.warnings = Array.isArray(data.warnings) ? data.warnings:[];

      if (!answer.images.length) throw new Error("Нет допустимых изображений");
      received = true;
      if (data.usage) answer.usageNote = usageNote(data.usage,model);
    } else {
      await readStream(response,event => {
        if (event.searching) searching = true;
        if (event.sources) {
          searching = false;
          answer.sources = event.sources;
          answer.searchQuery = event.searchQuery;
          answer.searchProvider = event.searchProvider;
        }
        if (event.searchWarning) answer.warnings = [event.searchWarning];
        if (event.searching || event.sources || event.searchWarning) schedulePaint();
        if (event.toolUsage) answer.toolUsageNote = usageNote(event.toolUsage,model);
        const choice = event.choices?.[0];
        const text = textFromContent(choice?.delta?.content) || choice?.delta?.refusal;
        if (text) {
          answer.content += text;
          received = true;
          schedulePaint();
        }
        if (choice?.finish_reason) answer.finish = choice.finish_reason;
        if (event.usage) answer.usageNote = usageNote(event.usage,model);
      });

      if (!received) {
        throw new Error(
          "API завершил запрос без текста. Причина завершения: "+
          (answer.finish || "не указана")
        );
      }
    }

  } catch(error) {
    if (beforeSaveFailed) {
      if (continuing) {
        for (const key of Object.keys(last)) delete last[key];
        Object.assign(last,previousContinuation);
      }
      chat.messages = beforeMessages;
      chat.title = beforeTitle;

      if (mode==="new") {
        input.value = draft;
        pending = draftAttachments;
        resizeInput();
        renderPending();
      }
      finalNotice = error.message;

    } else {
      if (error.name==="AbortError") {
        if (started) {
          answer.stopped = true;
        } else {
          answer.error = "Остановлено до отправки API-запроса.";
        }
      } else {
        answer.error = String(error.message || error);
        answer.diagnosticId = error.diagnosticId || answer.diagnosticId || null;
      }

      // При неудачном повторе сохраняем и прежний ответ, и диагностику попытки.
      if (continuing && !received) {
        finalNotice = answer.error || "Продолжение остановлено.";
        for (const key of Object.keys(answer)) delete answer[key];
        Object.assign(answer, previousContinuation);
      } else if (previousAnswer && !received) {
        chat.messages.splice(chat.messages.length-1,0,previousAnswer);
        finalNotice = "Предыдущий ответ сохранён. Новая попытка завершилась без результата.";
      }
    }

  } finally {
    clearTimeout(paintTimer);
    paintTimer = null;
    controller = null;
    searching = false;
    setBusy(false);

    if (state.current===chat) render(log.scrollHeight-log.scrollTop-log.clientHeight < 120);
    if (finalNotice) notice(finalNotice);
    if (!touchKeyboard.matches && document.activeElement === document.body &&
        !document.querySelector(".modal:not([hidden]), #sidebar.open")) {
      input.focus({preventScroll:true});
    }

    if (!beforeSaveFailed) {
      try {
        await saveChat(chat);
      } catch(error) {
        notice(
          "Ответ получен, но не сохранён на диск. Не закрывайте страницу. "+
          error.message
        );
      }
    }
  }
}

function usageNote(usage,model) {
  const incoming = usage.prompt_tokens ?? usage.input_tokens ??
    usage.promptTokenCount ?? 0;
  const outgoing = usage.completion_tokens ?? usage.output_tokens ??
    usage.candidatesTokenCount ?? 0;
  let text = "Токены: "+incoming+" вход + "+outgoing+" выход";
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ??
    usage.output_tokens_details?.reasoning_tokens;
  if (Number.isFinite(reasoning)) text += ", из них на рассуждение — "+reasoning;

  if (!model.img && model.mult!=null) {
    const total = usage.total_tokens ?? usage.totalTokenCount ?? incoming+outgoing;
    text += " · условная оценка квоты ≈ "+
      Math.round(total*model.mult).toLocaleString("ru")+" (×"+model.mult+")";
  }
  if (model.img) text += " · стоимость определяется шлюзом";
  return text;
}


/* Копирование, скачивание, диагностика */

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("Браузер запретил копирование");
}

function downloadBlob(blob,name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}

async function downloadImage(url) {
  url = safeURL(url);
  if (!url) return;
  try {
    const response = await fetch(url,{referrerPolicy:"no-referrer"});
    if (!response.ok) throw new Error("HTTP "+response.status);
    const blob = await response.blob();
    const extension = blob.type.includes("jpeg") ? "jpg":
      blob.type.includes("webp") ? "webp":
      blob.type.includes("gif") ? "gif":"png";
    downloadBlob(blob,"image."+extension);
  } catch(_) {
    if (/^https?:/.test(url)) {
      window.open(url,"_blank","noopener,noreferrer");
      notice("Автоматическое скачивание недоступно. Сохраните изображение в новой вкладке.");
    } else {
      notice("Не удалось скачать изображение.");
    }
  }
}

async function showDiagnostic(id) {
  $("#diagnosticModal").hidden = false;
  $("#diagnosticModal [data-close]").focus();
  $("#diagnosticText").textContent = "Загрузка…";
  try {
    const data = await api("/api/diagnostics/"+id);
    $("#diagnosticText").textContent = JSON.stringify(data,null,2);
  } catch(error) {
    $("#diagnosticText").textContent = error.message;
  }
}

function resizeInput() {
  input.style.height = "auto";
  if (input.value) input.style.height = input.scrollHeight + "px";
  updateSendButton();
}

function updateSendButton() {
  $("#sendButton").disabled = busy || fileBusy || (!pending.length && !input.value.trim());
}

new ResizeObserver(resizeInput).observe(workspace);

function closeModal(id) {
  $("#"+id).hidden = true;
  if (id==="settingsModal") renderHeader();
  if (id==="modelsModal") {
    (modelOpener?.isConnected ? modelOpener : $("#modelButton")).focus({preventScroll:true});
    modelOpener = null;
  }
  else if (["settingsModal","appearanceModal","studioModal"].includes(id)) $("#settingsButton").focus();
  else if (id==="previewModal" || id==="diagnosticModal") {
    if (replyOrigin?.isConnected) replyOrigin.focus({preventScroll:true});
    replyOrigin = null;
  }
}

const extensions = {
  python:"py",python3:"py",py:"py",javascript:"js",js:"js",
  typescript:"ts",ts:"ts",tsx:"tsx",jsx:"jsx",html:"html",
  css:"css",json:"json",yaml:"yaml",yml:"yml",bash:"sh",
  sh:"sh",powershell:"ps1",sql:"sql",rust:"rs",rs:"rs",
  go:"go",java:"java",c:"c",cpp:"cpp","c++":"cpp",
  cs:"cs","c#":"cs",php:"php",ruby:"rb",markdown:"md",md:"md"
};


/* События */

$("#newButton").onclick = $("#newShortcut").onclick = newChat;
$("#webMode").onchange = event => {
  state.settings.webMode = event.target.dataset.mode = event.target.value;
  updateModeLabels();
  saveSettings();
};

$("#reasoningEffort").onchange = event => {
  const model = currentModel();
  if (!model || model.img) return;
  const value = event.target.dataset.mode = event.target.value;
  updateModeLabels();
  if (value === "auto") delete state.settings.reasoningByModel[model.id];
  else state.settings.reasoningByModel[model.id] = value;
  saveSettings();
};
$("#chatSearch").oninput = renderSidebar;
for (const button of document.querySelectorAll("[data-model-type]")) {
  button.onclick = () => {
    if (["monitor", "favorites"].includes(modelType) || ["monitor", "favorites"].includes(button.dataset.modelType)) {
      providerSelect.value = "";
    }
    modelType = button.dataset.modelType;
    updateCatalogOptions();
    renderModelList();
  };
}
$("#useImageHistory").onchange = async event => {
  if (!state.current) return;
  state.current.imageContext = event.target.checked ? "history" : "current";
  renderHeader();
  try { await saveChat(); } catch(error) { notice(error.message); }
};
$("#menuButton").onclick = () => toggleHistory(true);
$("#closeSidebar").onclick = $("#drawerShade").onclick = () => toggleHistory(false);
mobileLayout.addEventListener("change", syncSidebar);
syncSidebar();

$("#sendButton").onclick = () => send();
$("#stopButton").onclick = () => {
  controller?.abort();
  notice(
    "Ожидание остановлено. Провайдер может продолжать генерацию."
  );
};
$("#attachButton").onclick = () => $("#fileInput").click();
$("#fileInput").onchange = event => {
  addFiles([...event.target.files]);
  event.target.value = "";
};
input.oninput = resizeInput;
input.onkeydown = event => {
  if (event.key==="Enter" && !event.shiftKey && !event.isComposing &&
      (!touchKeyboard.matches || event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    send();
  }
};
input.addEventListener("paste",event => {
  const files = [...event.clipboardData.files];
  if (files.length && !busy) {
    event.preventDefault();
    addFiles(files);
  }
});
window.addEventListener("dragover",event => event.preventDefault());
window.addEventListener("drop",event => {
  event.preventDefault();
  if (!busy && event.dataTransfer.files.length) {
    addFiles([...event.dataTransfer.files]);
  }
});

document.addEventListener("click",event => {
  document.querySelectorAll(".chat-more[open], .reply-more[open]").forEach(details => {
    if (!details.contains(event.target) || event.target.closest("button")) details.open = false;
  });
  const button = event.target.closest("[data-close]");
  if (button) closeModal(button.dataset.close);
  if (event.target.classList.contains("modal")) closeModal(event.target.id);
});
document.addEventListener("keydown",event => {
  const modal = document.querySelector(".modal:not([hidden])");
  const drawer = $("#sidebar.open");
  const menu = document.querySelector(".chat-more[open], .reply-more[open]");
  if (event.key==="Escape" && modal) closeModal(modal.id);
  else if (event.key==="Escape" && menu) {
    menu.open = false;
    menu.querySelector("summary").focus();
  }
  else if (event.key==="Escape" && drawer) setDrawer(false, true);
  if (event.key==="Tab" && (modal || drawer) && !event.defaultPrevented) {
    const controls = [...(modal || drawer).querySelectorAll("button, input, select, textarea, summary")]
      .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = controls[0], last = controls[controls.length-1];
    if (event.shiftKey && document.activeElement===first) { event.preventDefault(); last.focus(); }
    if (!event.shiftKey && document.activeElement===last) { event.preventDefault(); first.focus(); }
  }
});

$("#chatList").onclick = async event => {
  if (busy || fileBusy) return notice("Дождитесь завершения текущей операции.");
  const row = event.target.closest(".chat-row");
  const action = event.target.closest("[data-side]")?.dataset.side;
  if (!row || !action) return;
  const id = row.dataset.id;

  try {
    if (action==="delete") {
      if (!confirm("Удалить чат? Файлы изображений останутся в папке assets.")) return;
      await chatQueue;
      await api("/api/chats/"+id,{method:"DELETE"});
      state.chats = state.chats.filter(chat=>chat.id!==id);
      if (state.current.id===id) newChat();
      else renderSidebar();

    } else if (action==="rename") {
      const title = prompt(
        "Название чата:",
        state.chats.find(chat=>chat.id===id)?.title || ""
      );
      if (!title?.trim()) return;
      const chat = state.current.id===id
        ? state.current : await api("/api/chats/"+id);
      chat.title = title.trim().slice(0,200);
      await saveChat(chat);

    } else {
      await openChat(id);
    }
  } catch(error) {
    notice(error.message);
  }
};

let replyOrigin = null;
messagesElement.onclick = async event => {
  try {
    const image = event.target.closest(".preview-button")?.querySelector("img");
    if (image) {
      replyOrigin = image.parentElement;
      const message = state.current.messages[+image.dataset.message];
      previewURL = safeURL(message.images[+image.dataset.image]);
      $("#previewImage").src = previewURL;
      $("#previewImage").referrerPolicy = "no-referrer";
      $("#referencePreview").disabled = busy;
      $("#previewModal").hidden = false;
      $("#previewModal [data-close]").focus();
      return;
    }

    const button = event.target.closest("button");
    if (!button) return;

    if (button.dataset.codeAction) {
      const container = button.closest(".code");
      const code = codeStore.get(container.dataset.code);
      if (!code) return;

      if (button.dataset.codeAction==="copy") {
        await copyText(code.text);
        button.textContent = "Скопировано";
        setTimeout(()=>button.textContent="Копировать",1200);
      } else if (button.dataset.codeAction==="download") {
        const extension = extensions[code.language.toLowerCase()] || "txt";
        downloadBlob(
          new Blob([code.text],{type:"text/plain;charset=utf-8"}),
          "code."+extension
        );
      } else {
        const wrapped = container.classList.toggle("wrapped");
        codePreferences.set(code.key,wrapped);
        button.textContent = wrapped ? "Без переноса":"Перенос";
      }
      return;
    }

    const action = button.dataset.action;
    const message = state.current.messages[+button.dataset.i];

    if (action==="toggle-attachments") {
      if (busy || fileBusy || !message || message.role!=="user") return;

      message.attachmentsDisabled = !message.attachmentsDisabled;

      // Если запрос прежде был неудачным, разрешаем вернуть его текст
      // в историю без проблемных файлов.
      message.contextIncluded = message.attachmentsDisabled;

      render(false);
      await saveChat();

      notice(message.attachmentsDisabled
        ? "Вложения исключены из следующих запросов. " +
          "Файлы и переписка сохранены. Можно продолжать этот чат."
        : "Передача вложений восстановлена. " +
          "Неудачный запрос можно отправить кнопкой «Повторить».");
      return;
    }

    if (action==="copy") {
      await copyText(message.content || "");
      const icon = button.querySelector("use");
      icon.setAttribute("href", "#check");
      button.setAttribute("aria-label", "Скопировано");
      setTimeout(() => {
        icon.setAttribute("href", "#copy");
        button.setAttribute("aria-label", "Копировать ответ");
      }, 1500);
    }
    if (action==="diagnostic") {
      replyOrigin = button.closest("details").querySelector("summary");
      await showDiagnostic(message.diagnosticId);
    }
    if (action==="reference") addReference(message.images[+button.dataset.image]);
    if (action==="download-image") await downloadImage(message.images[+button.dataset.image]);
    if (action==="regen") send("regen");
    if (action==="other") openModels("regen", button.closest("details").querySelector("summary"));
    if (action==="continue") send("continue");

  } catch(error) {
    notice(error.message);
  }
};

$("#downloadPreview").onclick = () => downloadImage(previewURL);
$("#referencePreview").onclick = () => {
  if (busy) return;
  addReference(previewURL);
  closeModal("previewModal");
};
$("#copyDiagnostic").onclick = async () => {
  try {
    await copyText($("#diagnosticText").textContent);
    notice("Диагностика скопирована.");
  } catch(error) {
    notice(error.message);
  }
};

async function refreshKeyStatus() {
  const result = await api("/api/key-status");
  const sources = {
    environment: "Сейчас используется ключ из переменной ROUTMY_API_KEY. Она имеет приоритет перед сохранённым ключом.",
    vault: "Используется сохранённый ключ.",
    none: "API-ключ не настроен."
  };
  $("#keyVaultStatus").textContent = sources[result.source];
  $("#keyStorageInfo").textContent = result.storage === "private_file"
    ? "Ключ хранится открытым текстом в ~/.my-chat/api.key. Читать и менять файл может только владелец."
    : "Windows шифрует сохранённый ключ через DPAPI для вашей учётной записи.";
}
$("#saveApiKey").onclick = async () => {
  const key = $("#apiKeyInput").value;
  if (!key.trim()) {
    $("#apiKeyInput").focus();
    $("#keyFeedback").textContent = "Сначала введите API-ключ.";
    return;
  }
  try {
    await api("/api/key", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({key})});
    $("#apiKeyInput").value = "";
    $("#keyFeedback").textContent = "Ключ сохранён.";
    await refreshKeyStatus();
    await loadModels();
  } catch (error) { $("#keyFeedback").textContent = error.message; }
};
$("#deleteApiKey").onclick = async () => {
  try {
    await api("/api/key", {method:"DELETE"});
    $("#keyFeedback").textContent = "Сохранённый ключ удалён.";
    await refreshKeyStatus();
    await loadModels();
  } catch (error) { $("#keyFeedback").textContent = error.message; }
};
$("#settingsButton").onclick = () => {
  fillSettings();
  showSettingsSection("home");
  $("#settingsModal").hidden = false;
  $("#settingsModal [data-close]").focus();
};
function showSettingsSection(section) {
  const home = section === "home";
  document.querySelector(".settings-hub").hidden = !home;
  $("#hubHome").hidden = home;
  $("#settingsTitle").textContent = home ? "Настройки" : $('[data-hub="'+section+'"] strong').textContent;
  $("#hubChatPanel").hidden = section !== "chat";
  $("#hubKeyPanel").hidden = section !== "key";
  $("#updateStatus").hidden = !home || !$("#updateStatus").textContent;
  $("#settingsModal .card").scrollTop = 0;
  if (!home) $("#hubHome").focus();
  if (section === "key") {
    $("#keyFeedback").textContent = "";
    refreshKeyStatus().catch(error => $("#keyVaultStatus").textContent = error.message);
  }
}
$("#updateApp").onclick = async () => {
  const button = $("#updateApp");
  const status = $("#updateStatus");
  status.hidden = false;
  if (busy || fileBusy) {
    status.textContent = "Дождитесь завершения ответа или загрузки файла.";
    return;
  }
  if (input.value || pending.length) {
    status.textContent = "Перед обновлением отправьте или уберите черновик сообщения и вложения.";
    return;
  }
  button.disabled = true;
  status.textContent = "Проверяем обновления…";
  try {
    await Promise.all([chatQueue, flushSettings()]);
    const result = await api("/api/update", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"
    });
    if (result.restarting) {
      status.textContent = "Обновление загружено. Ожидаем перезапуска чата…";
      const deadline = Date.now() + 90000;
      let ready = false;
      while (!ready && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const attempt = new AbortController();
        const timer = setTimeout(() => attempt.abort(), 2500);
        try {
          const running = await api("/api/version", {signal:attempt.signal, cache:"no-store"});
          ready = running.version === result.version;
        } catch (_) {
          // В промежутке между процессами сервер недоступен.
        } finally {
          clearTimeout(timer);
        }
      }
      if (!ready) throw new Error("Сервер ещё не ответил. Проверьте окно запуска и обновите страницу.");
    }
    if (result.version !== document.querySelector('meta[name="app-revision"]').content) {
      if (busy || fileBusy || input.value || pending.length) {
        status.textContent = "Новая версия установлена. Обновите страницу после завершения работы.";
        return;
      }
      location.reload();
      return;
    }
    status.textContent = "Установлена последняя версия · " + result.version.slice(0, 7);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
document.querySelectorAll("[data-hub]").forEach(tile => tile.onclick = () => {
  const section = tile.dataset.hub;
  if (section === "chat" || section === "key") {
    showSettingsSection(section);
    return;
  }
  if (section === "models") { closeModal("settingsModal"); openModels("select", $("#settingsButton")); }
  if (section === "appearance") { closeModal("settingsModal"); document.querySelector("#appearanceButton")?.click(); }
  if (section === "studio") { closeModal("settingsModal"); document.querySelector("#studioButton")?.click(); }
});
$("#hubHome").onclick = () => {
  const section = $("[data-hub-panel]:not([hidden])").dataset.hubPanel;
  showSettingsSection("home");
  $('[data-hub="'+section+'"]').focus();
};
$("#personaSelect").onchange = event => {
  state.settings.persona = event.target.value;
  saveSettings(); fillSettings(); renderHeader();
};
$("#personaNew").onclick = () => {
  const item = {id:uid(),name:"Новая личность",prompt:""};
  state.settings.personas.push(item);
  state.settings.persona = item.id;
  saveSettings(); fillSettings();
  $("#personaName").select();
};
$("#personaDelete").onclick = () => {
  if (state.settings.personas.length<2) return alert("Нужна хотя бы одна личность");
  if (!confirm("Удалить личность?")) return;
  const id = persona().id;
  state.settings.personas = state.settings.personas.filter(item=>item.id!==id);
  state.settings.persona = state.settings.personas[0].id;
  saveSettings(); fillSettings(); renderHeader();
};
$("#personaName").oninput = event => {
  persona().name = event.target.value;
  const option = $("#personaSelect").selectedOptions[0];
  if (option) option.textContent = event.target.value;
  saveSettings(); renderHeader();
};
$("#personaPrompt").oninput = event => {
  persona().prompt = event.target.value; saveSettings();
};
$("#aboutInput").oninput = event => {
  state.settings.about = event.target.value; saveSettings();
};
$("#formatHint").onchange = event => {
  state.settings.hint = event.target.checked; saveSettings();
};
$("#autoTemperature").onchange = event => {
  state.settings.temp = event.target.checked ? null:+$("#temperature").value;
  saveSettings(); fillSettings();
};
$("#temperature").oninput = event => {
  state.settings.temp = +event.target.value;
  $("#temperatureValue").textContent = event.target.value;
  saveSettings();
};
$("#imageContext").onchange = event => {
  state.settings.imageContext = event.target.value;
  saveSettings(); renderHeader();
};
$("#textHistory").onchange = event => {
  state.settings.textHistory = event.target.value;
  saveSettings();
};


window.addEventListener("beforeunload",event => {
  if (busy || fileBusy) {
    event.preventDefault();
    event.returnValue = "";
  }
});


/* Запуск */

let lastCatalogNotice = "";
function showCatalogError(error) {
  lastCatalogNotice = "Не удалось загрузить модели: " + error.message;
  notice(lastCatalogNotice);
}

let catalogTimer, catalogRequest;

function renderCatalogStatus() {
  const monitor = modelType === "monitor";
  const timestamp = monitor ? state.healthUpdated : state.catalogUpdated;
  const updated = timestamp ? new Date(timestamp * 1000) : null;
  const time = $("#catalogTime");
  const stamp = updated?.toLocaleTimeString("ru-RU") || "";
  time.textContent = catalogLoading ? "Проверка…" : stamp;
  time.title = updated ? (monitor ? "Данные мониторинга · " : "Каталог обновлён · ") + updated.toLocaleString("ru-RU") : "";
  time.setAttribute("aria-label", catalogLoading ? "Проверяем статусы" : time.title);
  $("#refreshModels").setAttribute("aria-disabled", String(catalogLoading));
  const warnings = [];
  if (state.catalogStale) warnings.push("Каталог не обновлён. Цены приблизительные.");
  if (state.catalogOffline) warnings.push("Не удалось проверить статусы.");
  else if (state.legacyCatalog) warnings.push("Для мониторинга требуется перезапуск сервера чата.");
  else if (state.healthUnavailable) warnings.push("Мониторинг Routmy недоступен. Показаны известные статусы маршрутов.");
  $("#catalogWarning").hidden = !warnings.length;
  $("#catalogWarning").textContent = warnings.join(" ");
  $("#modelStatusFilter").disabled = state.catalogStale && (!state.healthUpdated || state.catalogOffline);
}

function refreshVisibleModels() {
  if ($("#modelsModal").hidden) return;
  const scroll = modelList.scrollTop;
  const providerScroll = providerList.scrollTop;
  const active = document.activeElement;
  const id = active?.closest(".model-row")?.dataset.id;
  renderModelList();
  if (id) {
    const row = modelList.querySelector('[data-id="' + CSS.escape(id) + '"]');
    const button = row?.querySelector("." + active.classList[0]);
    (button && !button.closest("[hidden]") ? button : modelSearch).focus({preventScroll:true});
  }
  modelList.scrollTop = scroll;
  providerList.scrollTop = providerScroll;
}

async function loadModels(poll=false) {
  if (poll && (catalogLoading || document.hidden || !state.current)) return;
  clearTimeout(catalogTimer);
  catalogRequest?.abort();
  const request = catalogRequest = new AbortController();
  const timeout = setTimeout(() => request.abort(), 30000);
  let delay = 60;
  catalogLoading = true;
  catalogError = "";
  renderCatalogStatus();
  if (!state.models.length) refreshVisibleModels();
  try {
    const catalog = await api(poll ? "/api/models?poll=1" : "/api/models?visit=1",
      {cache:"no-store", signal:request.signal});
    if (request !== catalogRequest) return;
    if (!Array.isArray(catalog.models) || !catalog.models.length) {
      throw new Error("Сервер не вернул список моделей.");
    }
    delay = catalog.poll_after || delay;
    state.catalogUpdated = catalog.updated;
    if (lastCatalogNotice && $("#status").textContent === lastCatalogNotice) notice("");
    lastCatalogNotice = "";
    const other = catalog.other || [];
    const changed = state.catalogOffline || state.catalogStale !== catalog.stale ||
      state.healthUpdated !== catalog.health_updated || JSON.stringify(state.models) !== JSON.stringify(catalog.models) ||
      JSON.stringify(state.otherModels) !== JSON.stringify(other);
    state.catalogOffline = false;
    state.legacyCatalog = !("health_updated" in catalog);
    state.healthUpdated = catalog.health_updated;
    state.healthUnavailable = catalog.health_unavailable;
    state.approximate = catalog.approximate;
    if (!changed) return;
    const firstLoad = !state.models.length;
    state.models = catalog.models;
    state.otherModels = other;
    state.catalogStale = catalog.stale;
    renderCatalogStatus();
    updateCatalogOptions();
    if (firstLoad) normalizeModel();
    renderHeader();
    refreshVisibleModels();
  } catch (error) {
    if (request !== catalogRequest) return;
    catalogError = error.message;
    if (state.models.length) {
      state.catalogOffline = true;
      state.catalogStale = true;
      renderCatalogStatus();
      renderHeader();
      refreshVisibleModels();
      return;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (request === catalogRequest) {
      catalogRequest = null;
      catalogLoading = false;
      renderCatalogStatus();
      if (!state.models.length) refreshVisibleModels();
      if (!document.hidden) catalogTimer = setTimeout(pollModels, delay * 1000);
    }
  }
}

function pollModels() {
  loadModels(true).catch(showCatalogError);
}

$("#refreshModels").onclick = () => {
  if (!catalogLoading) loadModels().catch(showCatalogError);
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(catalogTimer);
  else pollModels();
});
window.addEventListener("pageshow", event => { if (event.persisted) pollModels(); });

(async () => {
  try {
    const settings = await api("/api/settings");
    if (settings && typeof settings==="object") {
      Object.assign(state.settings,settings);
    }
  } catch(error) {
    notice("Настройки: "+error.message);
  }

  state.settings.personas = Array.isArray(state.settings.personas)
    ? state.settings.personas.filter(item=>item&&typeof item.id==="string")
      .map(item=>({
        id:item.id,
        name:typeof item.name==="string" ? item.name:"Личность",
        prompt:typeof item.prompt==="string" ? item.prompt:""
      }))
    : [];

  if (!state.settings.personas.length) {
    state.settings.personas = [{...defaultPersona}];
  }
  state.settings.favorites = Array.isArray(state.settings.favorites)
    ? state.settings.favorites.filter(item=>typeof item==="string") : [];
  if (!["current","history"].includes(state.settings.imageContext)) {
    state.settings.imageContext = "history";
  }
  if (!["all","recent","current"].includes(state.settings.textHistory)) state.settings.textHistory = "all";
  if (!["auto","always","off"].includes(state.settings.webMode)) state.settings.webMode = "auto";
  const savedEfforts = state.settings.reasoningByModel;
  if (!savedEfforts || typeof savedEfforts !== "object" || Array.isArray(savedEfforts)) {
    state.settings.reasoningByModel = {};
  }
  if (
    state.settings.temp!=null &&
    (typeof state.settings.temp!=="number" ||
     !Number.isFinite(state.settings.temp) ||
     state.settings.temp<0 || state.settings.temp>2)
  ) {
    state.settings.temp = null;
  }
  if (typeof state.settings.about!=="string") state.settings.about="";

  try {
    state.chats = await api("/api/chats");
  } catch(error) {
    notice(error.message);
  }

  state.current = makeChat();
  render(); renderSidebar(); renderHeader();

  try {
    await loadModels();
  } catch(error) {
    showCatalogError(error);
  }

  if (state.chats.length && !openSequence && !input.value && !pending.length) {
    await openChat(state.chats[0].id, true);
  }
  if (!mobileLayout.matches && !touchKeyboard.matches && !document.querySelector(".modal:not([hidden]), #sidebar.open")) input.focus();
})();
