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
  stalePrices:false,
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
  $("#menuButton").setAttribute("aria-expanded", String(open));
  if (open) $("#closeSidebar").focus();
  else if (restoreFocus && mobileLayout.matches) $("#menuButton").focus();
}

function notice(text) {
  $("#status").textContent = text || "";
}

function currentModel() {
  return state.models.find(item => item.id === state.current?.model);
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

  const preferred = state.models.find(
    item=>!item.img && item.tier==="Basic" && !item.variant
  ) || state.models[0];

  state.settings.model =
    canonicalModelId(state.settings.model) || preferred.id;

  state.current.model =
    canonicalModelId(state.current.model) || state.settings.model;

  state.settings.favorites = [...new Set(
    state.settings.favorites.map(canonicalModelId).filter(Boolean)
  )];
}


function newChat() {
  if (busy || fileBusy) return;
  openSequence++;
  state.current = makeChat();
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

async function openChat(id) {
  if (busy || fileBusy) return;
  const sequence = ++openSequence;
  try {
    const chat = await api("/api/chats/" + id);
    if (sequence !== openSequence || busy || fileBusy) return;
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

  let html = '<div class="meta author">'+esc(message.model?.split("/").pop() || "Ассистент")+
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
      '<img src="'+esc(url)+'" alt="'+esc(description || "Сгенерированное изображение")+'" '+
      'referrerpolicy="no-referrer" loading="lazy" '+
      'data-message="'+index+'" data-image="'+imageIndex+'">'+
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
    html += '<button data-action="copy" data-i="'+index+'">Копировать</button>';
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
  if (more) html += '<details class="reply-more"><summary>Ещё</summary><div class="actions">'+more+'</div></details>';
  html += "</div>";
  return html;
}

function render(scroll=true) {
  if (!state.current) return;
  const oldPosition = log.scrollTop;
  codeStore.clear();
  messagesElement.innerHTML = "";

  if (!state.current.messages.length) {
    messagesElement.innerHTML = '<div class="empty">Чем могу помочь?</div>';
  }

  state.current.messages.forEach((message,index) => {
    const element = document.createElement("div");
    element.className = "message " + message.role;
    element.innerHTML = messageHTML(message,index);
    messagesElement.appendChild(element);
  });

  log.scrollTop = scroll ? log.scrollHeight : oldPosition;
}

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
  for (const chat of state.chats) {
    if (query && !(chat.title || "Новый чат").toLocaleLowerCase("ru").includes(query)) continue;
    const row = document.createElement("div");
    row.className = "chat-row" + (chat.id===state.current?.id ? " active":"");
    row.dataset.id = chat.id;
    row.innerHTML =
      '<button class="chat-title" data-side="open">'+esc(chat.title || "Новый чат")+
      '</button><details class="chat-more"><summary aria-label="Действия с чатом">···</summary>'+
      '<div><button data-side="rename">Переименовать</button>'+
      '<button data-side="delete">Удалить</button></div></details>';
    list.appendChild(row);
  }
  if (query && !list.children.length) list.textContent = "Чаты не найдены";
}

function imageHistoryMode() {
  return state.current?.imageContext || state.settings.imageContext;
}

function renderHeader() {
  const model = currentModel();
  const image = Boolean(model?.img);
  $("#modelName").textContent = model?.name || state.current?.model || "Выбрать модель";
  $(".model-caption").textContent = image ? "Изображения" : "Модель чата";
  $("#modelButton").title = model?.id || "Выбрать модель";
  $("#contextControl").hidden = !image;
  $("#textModes").hidden = image;
  $("#webMode").value = $("#webMode").dataset.mode = state.settings.webMode;
  $("#reasoningEffort").value = $("#reasoningEffort").dataset.mode = reasoningFor(model);
  $("#reasoningEffort").disabled = busy || !model;
  $("#useImageHistory").checked = imageHistoryMode() === "history";
  input.placeholder = image ? "Опишите изображение…" : "Напишите сообщение…";
  const action = image ? "Создать изображение" : "Отправить";
  $("#sendButton").setAttribute("aria-label", action);
  $("#sendButton").title = action;
}

function setBusy(value) {
  busy = value;
  $("#sendButton").hidden = value;
  $("#stopButton").hidden = !value;
  $("#newButton").disabled = value;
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

function openModels(mode="select", type="all") {
  if (busy || fileBusy || !state.current) return;
  modelMode = mode;
  modelChat = state.current.id;
  $("#modelsTitle").textContent = mode==="regen" ? "Повторить другой моделью":"Модели";
  $("#modelSearch").value = "";
  modelType = type;
  if (type!=="all") $("#modelTierFilter").value = "all";
  $("#modelsModal").hidden = false;
  renderModelList();
  (touchKeyboard.matches ? $("#modelsModal [data-close]") : $("#modelSearch")).focus();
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
  return providerNames[id] || id;
}

function modelPrice(model) {
  if (model.id === "rplab/preset") return "По пресету";
  if (!Number.isFinite(model.mult)) return "Цена неизвестна";
  return (state.stalePrices ? "≈ " : "") + "×" + model.mult;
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

function renderModelList() {
  const query = $("#modelSearch").value.trim().toLowerCase();
  const words = query.split(/\s+/).filter(Boolean);
  for (const button of document.querySelectorAll("[data-model-type]")) {
    button.setAttribute("aria-pressed", String(button.dataset.modelType === modelType));
  }
  const tier = $("#modelTierFilter").value;
  const sort = $("#modelSort").value;
  const variants = $("#modelVariants").checked;
  const favorites = new Set(state.settings.favorites);
  const list = $("#modelList");

  const filtered = state.models.filter(model => {
    if (modelType==="chat" && model.img) return false;
    if (modelType==="images" && !model.img) return false;
    if (tier!=="all" && model.tier!==tier) return false;
    if (!variants && model.variant) return false;

    const searchable = [
      model.id,
      providerTitle(model.provider),
      model.tier,
      model.type
    ].join(" ").toLowerCase();

    return words.every(word => searchable.includes(word));
  });

  const compare = (a,b) => {
    if (sort==="costAsc" || sort==="costDesc") {
      if ((a.mult == null) !== (b.mult == null)) return a.mult == null ? 1 : -1;
      const difference = a.mult - b.mult;
      if (difference) return sort==="costAsc" ? difference : -difference;
    }
    if (sort==="name") return modelCollator.compare(a.id,b.id);
    return compareModelVersions(a,b);
  };

  const groups = [];
  const favoriteModels = filtered.filter(model=>favorites.has(model.id));

  if (favoriteModels.length) {
    groups.push(["Избранное",favoriteModels.sort(compare)]);
  }

  for (const image of [false,true]) {
    const models = filtered.filter(
      model=>model.img===image && !favorites.has(model.id)
    );
    const providers = [...new Set(models.map(model=>model.provider))].sort(
      (a,b)=>modelCollator.compare(providerTitle(a),providerTitle(b))
    );

    for (const provider of providers) {
      groups.push([
        (image ? "Изображения" : "Текст") + " · " + providerTitle(provider),
        models.filter(model=>model.provider===provider).sort(compare)
      ]);
    }
  }

  list.innerHTML = "";
  $("#modelCount").textContent =
    "Моделей: " + filtered.length + (state.stalePrices ? " · Цены не удалось проверить" : "");

  for (const [title,models] of groups) {
    const heading = document.createElement("div");
    heading.className = "section";
    heading.textContent = title + " · " + models.length;
    list.appendChild(heading);

    for (const model of models) {
      const row = document.createElement("div");
      row.className = "model-row" +
        (model.id===state.current?.model ? " selected" : "");

      const pick = document.createElement("button");
      pick.className = "model-pick";

      const tierName = model.plan || model.tier;
      const description = [
        modelPrice(model),
        tierName && tierName !== "Unknown" ? tierName : "",
        model.available === false ? "недоступна для текущего ключа" : "",
      ].filter(Boolean).join(" · ");

      pick.innerHTML =
        "<span>" + esc(model.name || model.id) + "</span>" +
        "<small>" + esc(description) + "</small>";
      pick.title = model.id;

      pick.onclick = async () => {
        if (busy || fileBusy || state.current.id!==modelChat) return;

        state.current.model = state.settings.model = model.id;
        saveSettings();
        renderHeader();
        closeModal("modelsModal");

        if (modelMode==="regen") {
          send("regen");
        } else {
          render(false);
          try {
            await saveChat();
          } catch(error) {
            notice(error.message);
          }
        }
      };

      const star = document.createElement("button");
      star.className = "star";
      star.textContent = favorites.has(model.id) ? "★" : "☆";
      star.title = "Избранное";
      star.setAttribute(
        "aria-label",
        (favorites.has(model.id) ? "Убрать из избранного: " :
          "В избранное: ") + model.id
      );
      star.setAttribute("aria-pressed",String(favorites.has(model.id)));

      star.onclick = () => {
        const existing = state.settings.favorites;
        state.settings.favorites = existing.includes(model.id)
          ? existing.filter(id=>id!==model.id)
          : [...existing,model.id];

        saveSettings();
        renderModelList();
      };

      row.append(pick,star);
      list.appendChild(row);
    }
  }

  if (!filtered.length) {
    list.textContent = "Модели не найдены. Проверьте поиск и фильтры.";
  }
}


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
  $("#sendButton").disabled = true;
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
    $("#sendButton").disabled = busy;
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
  input.style.height = Math.min(input.scrollHeight,230)+"px";
}

function closeModal(id) {
  $("#"+id).hidden = true;
  if (id==="settingsModal") renderHeader();
  if (id==="modelsModal") $("#modelButton").focus();
  else if (["settingsModal","appearanceModal","studioModal"].includes(id)) $("#settingsButton").focus();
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

$("#newButton").onclick = newChat;
$("#webMode").onchange = event => {
  state.settings.webMode = event.target.dataset.mode = event.target.value;
  saveSettings();
};

$("#reasoningEffort").onchange = event => {
  const model = currentModel();
  if (!model || model.img) return;
  const value = event.target.dataset.mode = event.target.value;
  if (value === "auto") delete state.settings.reasoningByModel[model.id];
  else state.settings.reasoningByModel[model.id] = value;
  saveSettings();
};
$("#chatSearch").oninput = renderSidebar;
for (const button of document.querySelectorAll("[data-model-type]")) {
  button.onclick = () => {
    modelType = button.dataset.modelType;
    renderModelList();
  };
}
$("#useImageHistory").onchange = async event => {
  if (!state.current) return;
  state.current.imageContext = event.target.checked ? "history" : "current";
  renderHeader();
  try { await saveChat(); } catch(error) { notice(error.message); }
};
$("#menuButton").onclick = () => setDrawer(true);
$("#closeSidebar").onclick = $("#drawerShade").onclick = () => setDrawer(false, true);
mobileLayout.addEventListener("change", () => setDrawer(false));
setDrawer(false);

$("#modelSearch").oninput = renderModelList;
for (const id of [
  "modelTierFilter","modelSort","modelVariants"
]) {
  $("#" + id).onchange = renderModelList;
}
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
  if (event.key==="Escape" && modal) closeModal(modal.id);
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

messagesElement.onclick = async event => {
  try {
    const image = event.target.closest(".image-card img");
    if (image) {
      const message = state.current.messages[+image.dataset.message];
      previewURL = safeURL(message.images[+image.dataset.image]);
      $("#previewImage").src = previewURL;
      $("#previewImage").referrerPolicy = "no-referrer";
      $("#referencePreview").disabled = busy;
      $("#previewModal").hidden = false;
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

    if (action==="copy") await copyText(message.content || "");
    if (action==="diagnostic") await showDiagnostic(message.diagnosticId);
    if (action==="reference") addReference(message.images[+button.dataset.image]);
    if (action==="download-image") await downloadImage(message.images[+button.dataset.image]);
    if (action==="regen") send("regen");
    if (action==="other") openModels("regen");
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
  if (!key.trim()) return notice("Сначала введите API-ключ.");
  try {
    await api("/api/key", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({key})});
    $("#apiKeyInput").value = "";
    notice("Ключ сохранён.");
    await refreshKeyStatus();
    await loadModels();
  } catch (error) { notice(error.message); }
};
$("#deleteApiKey").onclick = async () => {
  try {
    await api("/api/key", {method:"DELETE"});
    notice("Сохранённый ключ удалён.");
    await refreshKeyStatus();
    await loadModels();
  } catch (error) { notice(error.message); }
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
  $("#hubSectionBar").hidden = home;
  $("#hubChatPanel").hidden = section !== "chat";
  $("#hubKeyPanel").hidden = section !== "key";
  $("#updateStatus").hidden = !home || !$("#updateStatus").textContent;
  if (section === "key") refreshKeyStatus().catch(error => $("#keyVaultStatus").textContent = error.message);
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
  if (section === "models") { closeModal("settingsModal"); openModels(); }
  if (section === "appearance") { closeModal("settingsModal"); document.querySelector("#appearanceButton")?.click(); }
  if (section === "studio") { closeModal("settingsModal"); document.querySelector("#studioButton")?.click(); }
});
$("#hubHome").onclick = () => {
  document.querySelectorAll(".modal").forEach(modal => modal.hidden = true);
  $("#settingsModal").hidden = false;
  showSettingsSection("home");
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

async function loadModels() {
  const catalog = await api("/api/models?visit=1", {cache:"no-store"});
  state.models = catalog.models;
  state.stalePrices = catalog.stale;
  normalizeModel();
  renderHeader();
  if (!$("#modelsModal").hidden) renderModelList();
}

window.addEventListener("pageshow", event => {
  if (event.persisted) loadModels().catch(error => notice(error.message));
});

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
    notice("Не удалось загрузить модели: "+error.message);
  }

  if (state.chats.length) await openChat(state.chats[0].id);
  if (!mobileLayout.matches && !touchKeyboard.matches && !document.querySelector(".modal:not([hidden]), #sidebar.open")) input.focus();
})();
