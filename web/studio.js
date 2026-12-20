(function () {
  "use strict";

  if (document.getElementById("studioButton")) return;

  const root = document.documentElement;
  const main = document.querySelector("main");
  const header = document.querySelector("main > header");
  const messages = document.getElementById("messages");
  if (!main || !header || !messages) return;

  const KEY = "local-chat-studio-v1";
  const EFFECTS = ["none", "rain", "stars", "snow", "fireflies", "fog"];
  const POSITIONS = [
    "center", "top", "bottom", "left", "right",
    "left top", "right top", "left bottom", "right bottom"
  ];
  const DEFAULT_QUICK = [
    {label:"Разобрать код", prompt:"Помоги разобраться в коде. "},
    {label:"Придумать сюжет", prompt:"Помоги придумать сюжет. "},
    {label:"Объяснить тему", prompt:"Объясни понятным языком следующую тему: "},
    {label:"Просто поговорить", prompt:"Давай поговорим. "}
  ];
  const IMAGE_QUICK = [
    {label:"Иллюстрация", prompt:"Нарисуй иллюстрацию акварелью. В центре композиции — ", icon:"feather"},
    {label:"Фотография", prompt:"Создай фотографию при естественном освещении. В кадре — ", icon:"picture"},
    {label:"Логотип", prompt:"Создай простой и узнаваемый логотип для ", icon:"layers"},
    {label:"Идея постера", prompt:"Создай выразительный постер на тему «", icon:"bulb"}
  ];

  const clone = value => JSON.parse(JSON.stringify(value));
  const limit = (value, min, max, fallback) => {
    const number = Number(value);
    return Number.isFinite(number)
      ? Math.max(min, Math.min(max, number)) : fallback;
  };
  const text = (value, max, fallback="") =>
    typeof value === "string" ? value.slice(0, max) : fallback;
  const hex = (value, fallback) =>
    typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
      ? value : fallback;

  function themeValues(value) {
    value = value && typeof value === "object" ? value : {};
    return {
      name:text(value.name, 60, "Моя тема"),
      accent:hex(value.accent, "#a5bfff"),
      background:hex(value.background, "#111722"),
      radius:limit(value.radius, 0, 30, 16),
      opacity:limit(value.opacity, 40, 100, 94)
    };
  }

  function cleanSettings(value) {
    value = value && typeof value === "object" ? value : {};
    const wallpaper = value.wallpaper || {};
    const welcome = value.welcome || {};
    const quick = Array.isArray(welcome.quick) ? welcome.quick : [];
    return {
      effect:EFFECTS.includes(value.effect) ? value.effect : "none",
      intensity:limit(value.intensity, 0, 100, 45),
      wallpaper:{
        enabled:wallpaper.enabled === true,
        dark:limit(wallpaper.dark, 0, 90, 45),
        blur:limit(wallpaper.blur, 0, 24, 3),
        saturation:limit(wallpaper.saturation, 0, 200, 90),
        position:POSITIONS.includes(wallpaper.position)
          ? wallpaper.position : "center",
        fit:wallpaper.fit === "contain" ? "contain" : "cover"
      },
      custom:value.custom === true,
      theme:themeValues(value.theme),
      presets:(Array.isArray(value.presets) ? value.presets : [])
        .slice(0, 24).map(themeValues),
      welcome:{
        title:text(welcome.title, 80, "С чего начнём?"),
        subtitle:text(welcome.subtitle, 180),
        clock:welcome.clock === true,
        quick:DEFAULT_QUICK.map((item, index) => ({
          label:text(quick[index]?.label, 45, item.label),
          prompt:text(quick[index]?.prompt, 2000, item.prompt)
        }))
      }
    };
  }

  let raw;
  let storageWarning = "";
  try {
    raw = JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch (_) {
    storageWarning = "Не удалось прочитать сохранённые настройки.";
  }

  let settings = cleanSettings(raw);
  let saveTimer = null;

  function status(value) {
    const target = document.getElementById("studioStatus");
    if (target) target.textContent = value;
  }

  function saveNow() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch (_) {
      status(
        "Браузер запретил сохранение настроек или исчерпал место. " +
        "Текущие изменения действуют до перезагрузки."
      );
    }
  }

  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 180);
  }

  /* Сцена: только локальные графические слои. */
  const scene = document.createElement("div");
  scene.className = "studio-scene";
  scene.setAttribute("aria-hidden", "true");
  scene.innerHTML =
    '<div class="studio-wallpaper"></div>' +
    '<div class="studio-shade"></div><canvas></canvas>';
  main.prepend(scene);

  const wallpaperElement = scene.querySelector(".studio-wallpaper");
  const shade = scene.querySelector(".studio-shade");
  const canvas = scene.querySelector("canvas");
  const ctx = canvas.getContext("2d");

  const customStyle = document.createElement("style");
  customStyle.id = "studio-custom-colors";
  document.head.appendChild(customStyle);

  const button = document.createElement("button");
  button.id = "studioButton";
  button.type = "button";
  button.textContent = "Студия";
  button.title = "Атмосфера, обои, свои темы и стартовый экран";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-controls", "studioModal");
  button.hidden = true;
  header.appendChild(button);

  const modal = document.createElement("div");
  modal.id = "studioModal";
  modal.className = "modal";
  modal.hidden = true;
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "studioTitle");

  modal.innerHTML = `
    <div class="card">
      <div class="row">
        <h3 id="studioTitle">Студия оформления</h3>
        <div class="spacer"></div>
        <button type="button" class="icon-button" id="studioClose" aria-label="Закрыть" title="Закрыть"><svg class="icon" aria-hidden="true"><use href="#close"/></svg></button>
      </div>

      <div class="studio-tabs" role="tablist" aria-label="Разделы студии">
        <button role="tab" id="st-tab-atmosphere"
          data-st-tab="atmosphere" aria-controls="st-panel-atmosphere">
          Атмосфера
        </button>
        <button role="tab" id="st-tab-wallpaper"
          data-st-tab="wallpaper" aria-controls="st-panel-wallpaper">
          Обои
        </button>
        <button role="tab" id="st-tab-theme"
          data-st-tab="theme" aria-controls="st-panel-theme">
          Своя тема
        </button>
        <button role="tab" id="st-tab-welcome"
          data-st-tab="welcome" aria-controls="st-panel-welcome">
          Стартовый экран
        </button>
      </div>

      <section class="studio-panel" role="tabpanel"
        id="st-panel-atmosphere" aria-labelledby="st-tab-atmosphere"
        data-st-panel="atmosphere">
        <label for="st-effect">Фоновые эффекты</label>
        <select id="st-effect">
          <option value="none">Без эффектов</option>
          <option value="rain">Дождь</option>
          <option value="stars">Звёздное поле</option>
          <option value="snow">Снег</option>
          <option value="fireflies">Светлячки</option>
          <option value="fog">Туман</option>
        </select>

        <label for="st-intensity">
          Интенсивность <output id="st-intensity-out"></output>
        </label>
        <input id="st-intensity" type="range" min="0" max="100">

        <p class="studio-note">
          Эффект выбирается независимо от цветовой темы и обоев.
          Поверхности сообщений остаются непрозрачными.
          При скрытой вкладке анимация останавливается.
          Системное уменьшение движения и выключенная анимация
          в разделе «Оформление» учитываются автоматически.
        </p>
      </section>

      <section class="studio-panel" role="tabpanel"
        id="st-panel-wallpaper" aria-labelledby="st-tab-wallpaper"
        data-st-panel="wallpaper" hidden>
        <input id="st-wall-file" type="file"
          accept="image/png,image/jpeg,image/webp" hidden>

        <div class="studio-controls">
          <button id="st-wall-load">Загрузить изображение</button>
          <button id="st-wall-delete">Удалить обои</button>
        </div>

        <label class="studio-check">
          <input id="st-wall-enabled" type="checkbox">
          Показывать сохранённые обои
        </label>

        <div class="studio-grid">
          <div>
            <label for="st-dark">
              Затемнение <output id="st-dark-out"></output>
            </label>
            <input id="st-dark" type="range" min="0" max="90">
          </div>
          <div>
            <label for="st-blur">
              Размытие <output id="st-blur-out"></output>
            </label>
            <input id="st-blur" type="range" min="0" max="24">
          </div>
          <div>
            <label for="st-saturation">
              Насыщенность <output id="st-saturation-out"></output>
            </label>
            <input id="st-saturation" type="range" min="0" max="200">
          </div>
          <div>
            <label for="st-position">Положение</label>
            <select id="st-position">
              <option value="center">По центру</option>
              <option value="top">Сверху</option>
              <option value="bottom">Снизу</option>
              <option value="left">Слева</option>
              <option value="right">Справа</option>
              <option value="left top">Слева сверху</option>
              <option value="right top">Справа сверху</option>
              <option value="left bottom">Слева снизу</option>
              <option value="right bottom">Справа снизу</option>
            </select>
          </div>
        </div>

        <label for="st-fit">Масштабирование</label>
        <select id="st-fit">
          <option value="cover">Заполнить фон с обрезкой краёв</option>
          <option value="contain">Показать изображение целиком</option>
        </select>

        <p class="studio-note">
          PNG, JPEG или WebP, до 20 МиБ.
          Обои не становятся вложением и не передаются модели.
          Для хранения браузер создаёт уменьшенную копию:
          не более 2560 пикселей по длинной стороне.
          Очистка данных сайта удалит обои и оформление.
        </p>
      </section>

      <section class="studio-panel" role="tabpanel"
        id="st-panel-theme" aria-labelledby="st-tab-theme"
        data-st-panel="theme" hidden>
        <label class="studio-check">
          <input id="st-custom" type="checkbox">
          Использовать мою палитру поверх базовой темы
        </label>

        <label for="st-theme-name">Название темы</label>
        <input id="st-theme-name" maxlength="60">

        <div class="studio-grid">
          <div>
            <label for="st-accent">Акцентный цвет</label>
            <input id="st-accent" type="color">
          </div>
          <div>
            <label for="st-background">Основной фон</label>
            <input id="st-background" type="color">
          </div>
          <div>
            <label for="st-radius">
              Округлость <output id="st-radius-out"></output>
            </label>
            <input id="st-radius" type="range" min="0" max="30">
          </div>
          <div>
            <label for="st-opacity">
              Непрозрачность панелей
              <output id="st-opacity-out"></output>
            </label>
            <input id="st-opacity" type="range" min="40" max="100">
          </div>
        </div>

        <div class="studio-controls">
          <button id="st-palette">Подобрать палитру из обоев</button>
        </div>
        <div id="st-palette-preview" class="studio-palette" hidden>
          <span id="st-preview-bg" class="studio-swatch"
            title="Предлагаемый фон"></span>
          <span id="st-preview-accent" class="studio-swatch"
            title="Предлагаемый акцент"></span>
          <span class="studio-note">Предпросмотр палитры</span>
          <button id="st-palette-apply">Применить палитру</button>
        </div>

        <div class="studio-controls">
          <button id="st-theme-save">Сохранить под этим названием</button>
          <button id="st-theme-export">Экспорт JSON</button>
          <button id="st-theme-import">Импорт JSON</button>
          <input id="st-theme-file" type="file" accept=".json" hidden>
        </div>

        <label for="st-presets">Сохранённые темы</label>
        <select id="st-presets"></select>
        <div class="studio-controls">
          <button id="st-preset-use">Применить выбранную</button>
          <button id="st-preset-delete">Удалить выбранную</button>
        </div>

        <p class="studio-note">
          Цвета текста подбираются автоматически.
          Выбор другой базовой темы в разделе «Оформление»
          отключает пользовательскую палитру, но не удаляет её.
          Экспорт содержит только палитру и параметры панелей —
          без обоев, ключей и переписки.
        </p>
      </section>

      <section class="studio-panel" role="tabpanel"
        id="st-panel-welcome" aria-labelledby="st-tab-welcome"
        data-st-panel="welcome" hidden>
        <label for="st-title">Название пространства</label>
        <input id="st-title" maxlength="80">

        <label for="st-subtitle">Подпись</label>
        <input id="st-subtitle" maxlength="180">

        <label class="studio-check">
          <input id="st-clock" type="checkbox">Показывать часы и дату
        </label>

        <div id="st-quick-editors"></div>
        <p class="studio-note">
          Стартовый экран виден в пустом чате.
          Быстрые кнопки заполняют поле ввода,
          но ничего не отправляют автоматически.
        </p>
      </section>

      <div id="studioStatus" role="status"></div>
    </div>
  `;
  document.body.appendChild(modal);

  const $ = id => document.getElementById(id);
  const editors = $("st-quick-editors");

  settings.welcome.quick.forEach((item, index) => {
    const block = document.createElement("div");
    block.className = "studio-quick-editor";

    const label = document.createElement("label");
    label.htmlFor = "st-quick-label-" + index;
    label.textContent = "Кнопка " + (index + 1);

    const name = document.createElement("input");
    name.id = label.htmlFor;
    name.maxLength = 45;

    const promptLabel = document.createElement("label");
    promptLabel.htmlFor = "st-quick-prompt-" + index;
    promptLabel.textContent = "Текст, который она вставляет";

    const prompt = document.createElement("textarea");
    prompt.id = promptLabel.htmlFor;
    prompt.rows = 2;
    prompt.maxLength = 2000;

    block.append(label, name, promptLabel, prompt);
    editors.appendChild(block);
  });

  let selectedTab = "atmosphere";

  function switchTab(name, focus=false) {
    selectedTab = name;
    modal.querySelectorAll("[data-st-tab]").forEach(tab => {
      const active = tab.dataset.stTab === name;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    });
    modal.querySelectorAll("[data-st-panel]").forEach(panel => {
      panel.hidden = panel.dataset.stPanel !== name;
    });
  }

  modal.querySelectorAll("[data-st-tab]").forEach(tab => {
    tab.onclick = () => switchTab(tab.dataset.stTab);
    tab.onkeydown = event => {
      const tabs = [...modal.querySelectorAll("[data-st-tab]")];
      const index = tabs.indexOf(tab);
      let next;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      if (next !== undefined) {
        event.preventDefault();
        switchTab(tabs[next].dataset.stTab, true);
      }
    };
  });

  function closeStudio() {
    saveNow();
    modal.hidden = true;
    document.getElementById("settingsButton").focus();
  }

  $("studioClose").onclick = closeStudio;
  modal.addEventListener("click", event => {
    if (event.target === modal) closeStudio();
  });
  modal.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeStudio();
    }
    if (event.key !== "Tab") return;

    const controls = [...modal.querySelectorAll(
      'button,input,select,textarea,[tabindex="0"]'
    )].filter(element =>
      !element.disabled && element.tabIndex >= 0 &&
      element.offsetParent !== null
    );
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  });

  // Не позволяем общему обработчику чата принять обои как вложение.
  modal.addEventListener("dragover", event => {
    event.preventDefault();
    event.stopPropagation();
  });
  modal.addEventListener("drop", event => {
    event.preventDefault();
    event.stopPropagation();
    status("Для обоев используйте кнопку «Загрузить изображение».");
  });

  /* Цветовая математика и пользовательская палитра. */
  function rgb(color) {
    return [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
  }
  function toHex(values) {
    return "#" + values.map(value =>
      Math.max(0, Math.min(255, Math.round(value)))
        .toString(16).padStart(2, "0")
    ).join("");
  }
  function mix(a, b, ratio) {
    const left = rgb(a), right = rgb(b);
    return toHex(left.map((value, index) =>
      value * (1 - ratio) + right[index] * ratio
    ));
  }
  function luminance(color) {
    const values = rgb(color).map(value => {
      value /= 255;
      return value <= .04045 ? value / 12.92 :
        Math.pow((value + .055) / 1.055, 2.4);
    });
    return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
  }
  function contrast(a, b) {
    const l1 = luminance(a), l2 = luminance(b);
    return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05);
  }
  function readable(color, background) {
    const target = luminance(background) > .3 ? "#000000" : "#ffffff";
    let result = color;
    for (let step=0; step<20 && contrast(result, background)<4.5; step++) {
      result = mix(result, target, .13);
    }
    return result;
  }
  function rgba(color, alpha) {
    return "rgba(" + rgb(color).join(",") + "," + alpha + ")";
  }

  function applyTheme() {
    root.dataset.studioCustom = settings.custom ? "on" : "off";
    if (!settings.custom) {
      customStyle.textContent = "";
      return;
    }

    const theme = settings.theme;
    const bg = theme.background;
    const light = luminance(bg) > .3;
    const toward = light ? "#000000" : "#ffffff";
    const panel = mix(bg, toward, light ? .025 : .065);
    const accent = readable(theme.accent, panel);
    const ink = light ? "#202328" : "#f0f3f8";
    const dim = readable(light ? "#626773" : "#a9b7ca", panel);
    const buttonInk = contrast("#000000", accent) >
      contrast("#ffffff", accent) ? "#000000" : "#ffffff";

    const vars = {
      "--bg":bg,
      "--side":mix(bg, toward, .035),
      "--panel":panel,
      "--line":mix(bg, toward, .23),
      "--text":readable(ink, panel),
      "--dim":dim,
      "--accent":accent,
      "--error":readable(light ? "#a32636" : "#ffa4b0", panel),
      "--theme-user":mix(panel, accent, .10),
      "--theme-user-line":mix(panel, accent, .35),
      "--theme-code":mix(bg, light ? "#000000" : "#000000", .04),
      "--theme-code-head":mix(panel, accent, .08),
      "--theme-inline":mix(panel, accent, .06),
      "--theme-selected":mix(panel, accent, .15),
      "--theme-warning":readable(light ? "#805514" : "#efd399", panel),
      "--theme-button-ink":buttonInk,
      "--theme-glow":rgba(accent, .12),
      "--theme-glass":rgba(panel, theme.opacity / 100),
      "--theme-radius":theme.radius + "px",
      "--studio-radius":theme.radius + "px",
      "--studio-surface":rgba(panel, theme.opacity / 100)
    };

    customStyle.textContent =
      ":root:root{" +
      "color-scheme:" + (light ? "light" : "dark") + ";" +
      Object.entries(vars).map(([key, value]) => key + ":" + value).join(";") +
      "}";
  }

  /* IndexedDB: только одна локальная нормализованная картинка. */
  let wallpaperURL = "";
  let wallpaperBusy = false;

  async function openDB() {
    if (!window.indexedDB) throw new Error("IndexedDB недоступна.");
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("local-chat-studio", 1);
      let settled = false;
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("assets")) {
          request.result.createObjectStore("assets");
        }
      };
      request.onerror = () => {
        settled = true;
        reject(request.error || new Error("Не удалось открыть IndexedDB."));
      };
      request.onblocked = () => {
        settled = true;
        reject(new Error(
          "Хранилище заблокировано другой вкладкой. Закройте остальные вкладки чата."
        ));
      };
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }

  async function asset(operation, blob) {
    const db = await openDB();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(
          "assets", operation === "get" ? "readonly" : "readwrite"
        );
        const store = transaction.objectStore("assets");
        const request = operation === "get"
          ? store.get("wallpaper")
          : operation === "put"
            ? store.put(blob, "wallpaper")
            : store.delete("wallpaper");
        let result;
        request.onsuccess = () => { result = request.result; };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(
          transaction.error || request.error ||
          new Error("Операция с обоями не завершена.")
        );
        transaction.onerror = () => {};
      });
    } finally {
      db.close();
    }
  }

  function imageFromURL(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Не удалось декодировать изображение."));
      image.src = url;
    });
  }

  async function normalizeImage(file) {
    if (!file || file.size > 20 * 1024 * 1024) {
      throw new Error("Обои должны быть не больше 20 МиБ.");
    }
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      throw new Error("Для обоев поддерживаются PNG, JPEG и WebP.");
    }

    const url = URL.createObjectURL(file);
    try {
      const image = await imageFromURL(url);
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!width || !height || width * height > 40000000) {
        throw new Error("Изображение слишком большое: предел — 40 мегапикселей.");
      }
      const scale = Math.min(1, 2560 / Math.max(width, height));
      const temp = document.createElement("canvas");
      temp.width = Math.max(1, Math.round(width * scale));
      temp.height = Math.max(1, Math.round(height * scale));
      const context = temp.getContext("2d");
      if (!context) throw new Error("Canvas недоступен.");
      context.drawImage(image, 0, 0, temp.width, temp.height);
      return await new Promise((resolve, reject) => {
        temp.toBlob(
          blob => blob ? resolve(blob) :
            reject(new Error("Не удалось подготовить обои.")),
          "image/webp", .9
        );
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function setWallpaper(blob) {
    const old = wallpaperURL;
    wallpaperURL = blob instanceof Blob ? URL.createObjectURL(blob) : "";
    wallpaperElement.style.backgroundImage = wallpaperURL
      ? 'url("' + wallpaperURL + '")' : "none";
    if (old) URL.revokeObjectURL(old);
    applyScene();
  }

  function lockWallpaper(value) {
    wallpaperBusy = value;
    ["st-wall-load", "st-wall-delete", "st-palette"].forEach(id => {
      $(id).disabled = value;
    });
  }

  $("st-wall-load").onclick = () => $("st-wall-file").click();
  $("st-wall-file").onchange = async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file || wallpaperBusy) return;

    lockWallpaper(true);
    status("Подготовка и локальное сохранение обоев…");
    try {
      const blob = await normalizeImage(file);
      await asset("put", blob);
      settings.wallpaper.enabled = true;
      setWallpaper(blob);
      syncControls();
      saveNow();
      status("Обои сохранены в браузере. Сервер и модель их не получали.");
    } catch (error) {
      status(error.message || String(error));
    } finally {
      lockWallpaper(false);
    }
  };

  $("st-wall-delete").onclick = async () => {
    if (wallpaperBusy) return;
    lockWallpaper(true);
    try {
      await asset("delete");
      settings.wallpaper.enabled = false;
      setWallpaper(null);
      syncControls();
      saveNow();
      status("Обои удалены из локального хранилища.");
    } catch (error) {
      status(error.message || String(error));
    } finally {
      lockWallpaper(false);
    }
  };

  function applyScene() {
    const shown = settings.wallpaper.enabled && Boolean(wallpaperURL);
    const wall = settings.wallpaper;
    root.dataset.studioWallpaper = shown ? "on" : "off";
    root.dataset.studioScene = shown ||
      (settings.effect !== "none" && settings.intensity > 0) ? "on" : "off";
    wallpaperElement.style.opacity = shown ? "1" : "0";
    wallpaperElement.style.backgroundPosition = wall.position;
    wallpaperElement.style.backgroundSize = wall.fit;
    wallpaperElement.style.filter =
      "blur(" + wall.blur + "px) saturate(" + wall.saturation / 100 + ")";
    shade.style.opacity = shown ? String(wall.dark / 100) : "0";
  }

  /* Canvas-атмосфера. Не более 30 кадров/с, ограниченный DPR. */
  let width = 1, height = 1;
  let particles = [];
  let frame = 0, lastFrame = 0;
  let pointerX = 0, pointerY = 0;
  let offsetX = 0, offsetY = 0;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function motionAllowed() {
    return !reduceMotion.matches && root.dataset.motion !== "off";
  }
  function activeEffect() {
    return Boolean(ctx) && settings.effect !== "none" && settings.intensity > 0;
  }

  function createParticles() {
    const amount = settings.intensity / 100;
    const small = width < 700;
    const maxima = {
      rain:small ? 85 : 150,
      stars:small ? 90 : 170,
      snow:small ? 55 : 95,
      fireflies:small ? 24 : 40,
      fog:7
    };
    const count = settings.effect === "none" || amount === 0 ? 0 :
      Math.max(1, Math.round((maxima[settings.effect] || 0) * amount));
    particles = Array.from({length:count}, () => ({
      x:Math.random() * width,
      y:Math.random() * height,
      size:.6 + Math.random() * 2,
      speed:.3 + Math.random() * .9,
      phase:Math.random() * Math.PI * 2,
      depth:.3 + Math.random() * .7
    }));
  }

  function resizeScene() {
    const rect = main.getBoundingClientRect();
    width = Math.max(1, rect.width);
    height = Math.max(1, rect.height);
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    if (ctx) ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    createParticles();
    restartAnimation();
  }

  function draw(dt, time) {
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (!activeEffect()) return;

    const intensity = settings.intensity / 100;
    const background = getComputedStyle(root).getPropertyValue("--bg").trim();
    const isLight = /^#[0-9a-f]{6}$/i.test(background) &&
      luminance(background) > .3;
    const cool = isLight ? "55,85,125" : "190,216,250";
    const t = time / 1000;

    offsetX += ((motionAllowed() ? pointerX : 0) - offsetX) * .07;
    offsetY += ((motionAllowed() ? pointerY : 0) - offsetY) * .07;

    for (const p of particles) {
      if (settings.effect === "rain") {
        p.y += dt * (210 + p.speed * 260);
        p.x -= dt * 35;
        if (p.y > height + 25) { p.y = -25; p.x = Math.random() * width; }
        if (p.x < -25) p.x = width + 25;

        ctx.strokeStyle = "rgba(" + cool + "," + (.12 + p.depth * .20) + ")";
        ctx.lineWidth = .6 + p.depth * .5;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - 2.5, p.y + 11 + p.depth * 14);
        ctx.stroke();
      }

      if (settings.effect === "stars") {
        p.y += dt * p.speed * 2;
        if (p.y > height) p.y = 0;
        const alpha = .25 + .35 * (.5 + .5 * Math.sin(t * .4 + p.phase));
        ctx.fillStyle = "rgba(" + cool + "," + alpha + ")";
        ctx.beginPath();
        ctx.arc(
          p.x + offsetX * p.depth * 10,
          p.y + offsetY * p.depth * 8,
          Math.max(.5, p.size * .55), 0, Math.PI * 2
        );
        ctx.fill();
      }

      if (settings.effect === "snow") {
        p.y += dt * (12 + p.speed * 22);
        p.x += dt * Math.sin(t * .3 + p.phase) * 8;
        if (p.y > height + 5) { p.y = -5; p.x = Math.random() * width; }
        if (p.x < -5) p.x = width + 5;
        if (p.x > width + 5) p.x = -5;
        ctx.fillStyle = "rgba(" + cool + "," + (.18 + p.depth * .35) + ")";
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }

      if (settings.effect === "fireflies") {
        p.x += dt * Math.sin(t * .35 + p.phase) * 11;
        p.y += dt * Math.cos(t * .28 + p.phase) * 7;
        if (p.x < 0) p.x = width;
        if (p.x > width) p.x = 0;
        if (p.y < 0) p.y = height;
        if (p.y > height) p.y = 0;
        const glow = .12 + .4 * Math.pow(.5 + .5 * Math.sin(t + p.phase), 2);
        const gradient = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 13);
        gradient.addColorStop(0, "rgba(255,218,118," + glow + ")");
        gradient.addColorStop(1, "rgba(255,218,118,0)");
        ctx.fillStyle = gradient;
        ctx.fillRect(p.x - 13, p.y - 13, 26, 26);
      }

      if (settings.effect === "fog") {
        p.x += dt * (3 + p.speed * 3);
        const radius = Math.min(width, height) * (.28 + p.depth * .3);
        if (p.x - radius > width) p.x = -radius;
        const y = p.y + Math.sin(t * .08 + p.phase) * 25;
        const gradient = ctx.createRadialGradient(p.x, y, 0, p.x, y, radius);
        gradient.addColorStop(0, "rgba(" + cool + "," + (.045 + intensity * .035) + ")");
        gradient.addColorStop(1, "rgba(" + cool + ",0)");
        ctx.fillStyle = gradient;
        ctx.fillRect(p.x - radius, y - radius, radius * 2, radius * 2);
      }
    }

    // Неспешные отражения, без вспышек молнии.
    if (settings.effect === "rain") {
      for (let index=0; index<3; index++) {
        const x = width * (.18 + index * .30);
        const alpha = (.018 + .025 * (.5 + .5 * Math.sin(t * .35 + index))) *
          intensity;
        const gradient = ctx.createRadialGradient(
          x, height * .94, 0, x, height * .94, width * .17
        );
        gradient.addColorStop(0, "rgba(" + cool + "," + alpha + ")");
        gradient.addColorStop(1, "rgba(" + cool + ",0)");
        ctx.fillStyle = gradient;
        ctx.fillRect(0, height * .65, width, height * .35);
      }
    }
  }

  function animate(now) {
    frame = 0;
    if (document.hidden || !motionAllowed() || !activeEffect()) return;

    if (!lastFrame) lastFrame = now;
    const elapsed = now - lastFrame;
    if (elapsed >= 1000 / 30) {
      draw(Math.min(elapsed / 1000, .07), now);
      lastFrame = now;
    }
    frame = requestAnimationFrame(animate);
  }

  function restartAnimation() {
    cancelAnimationFrame(frame);
    frame = 0;
    lastFrame = 0;
    draw(0, 0);
    if (!document.hidden && motionAllowed() && activeEffect()) {
      frame = requestAnimationFrame(animate);
    }
  }

  main.addEventListener("pointermove", event => {
    if (settings.effect !== "stars" || !motionAllowed()) return;
    const rect = main.getBoundingClientRect();
    pointerX = (event.clientX - rect.left) / Math.max(1, rect.width) - .5;
    pointerY = (event.clientY - rect.top) / Math.max(1, rect.height) - .5;
  }, {passive:true});
  main.addEventListener("pointerleave", () => {
    pointerX = pointerY = 0;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) saveNow();
    restartAnimation();
    updateClock();
  });
  if (reduceMotion.addEventListener) {
    reduceMotion.addEventListener("change", restartAnimation);
  } else {
    reduceMotion.addListener(restartAnimation);
  }
  if (window.ResizeObserver) {
    new ResizeObserver(resizeScene).observe(main);
  } else {
    window.addEventListener("resize", resizeScene);
  }

  let previousBaseTheme = root.dataset.theme;
  new MutationObserver(() => {
    if (root.dataset.theme !== previousBaseTheme) {
      previousBaseTheme = root.dataset.theme;
      if (settings.custom) {
        settings.custom = false;
        applyTheme();
        syncControls();
        saveSoon();
      }
    }
    restartAnimation();
  }).observe(root, {
    attributes:true,
    attributeFilter:["data-theme", "data-motion"]
  });

  /* Стартовый экран не вмешивается в историю или отправку. */
  function updateClock() {
    const clock = document.getElementById("studioWelcomeClock");
    if (!clock || document.hidden) return;
    const now = new Date();
    clock.textContent =
      now.toLocaleTimeString("ru-RU", {hour:"2-digit", minute:"2-digit"}) +
      " · " +
      now.toLocaleDateString("ru-RU", {day:"numeric", month:"long"});
  }

  function renderWelcome(force=false) {
    const empty = messages.querySelector(":scope > .empty");
    if (!empty || (empty.dataset.studioReady && !force)) return;

    empty.dataset.studioReady = "true";
    empty.classList.add("studio-welcome");
    empty.replaceChildren();
    empty.append(document.querySelector(".side-heading .orbit-mark").cloneNode(true));

    if (settings.welcome.clock) {
      const clock = document.createElement("div");
      clock.id = "studioWelcomeClock";
      clock.className = "studio-clock";
      empty.appendChild(clock);
    }

    const title = document.createElement("h1");
    const imageMode = !$("contextControl").hidden;
    const defaultTitle = "С чего начнём?";
    title.textContent = imageMode && (!settings.welcome.title || settings.welcome.title === defaultTitle)
      ? "Что нарисуем?" : settings.welcome.title || defaultTitle;
    const subtitle = document.createElement("p");
    subtitle.textContent = settings.welcome.subtitle;
    const grid = document.querySelector(".studio-quick-grid");
    grid.replaceChildren();
    const icons = ["code", "feather", "bulb", "chat"];

    for (const [index, saved] of settings.welcome.quick.entries()) {
      if (!saved.label.trim()) continue;
      const original = DEFAULT_QUICK[index];
      const custom = saved.label !== original.label || saved.prompt !== original.prompt;
      const item = imageMode && !custom ? IMAGE_QUICK[index] : saved;
      const quick = document.createElement("button");
      quick.type = "button";
      const icon = custom ? "write" : item.icon || icons[index];
      quick.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#' + icon + '"/></svg>';
      quick.append(item.label);
      quick.title = item.prompt;
      quick.onclick = () => {
        const input = document.getElementById("input");
        if (!input || input.disabled) return;
        if (input.value.trim() && !confirm(
          "Заменить текущий черновик текстом быстрой кнопки?"
        )) return;
        input.value = item.prompt;
        input.dispatchEvent(new Event("input", {bubbles:true}));
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      };
      grid.appendChild(quick);
    }

    empty.appendChild(title);
    if (subtitle.textContent) empty.appendChild(subtitle);
    updateClock();
  }

  new MutationObserver(() => renderWelcome()).observe(messages, {childList:true});
  new MutationObserver(() => renderWelcome(true)).observe($("contextControl"), {attributeFilter:["hidden"]});
  setInterval(updateClock, 15000);

  /* Связывание настроек с интерфейсом. */
  function syncPresets() {
    const select = $("st-presets");
    const old = select.value;
    select.replaceChildren();
    if (!settings.presets.length) {
      const option = new Option("Пока нет сохранённых тем", "");
      select.add(option);
    } else {
      settings.presets.forEach((preset, index) => {
        select.add(new Option(preset.name || "Без названия", String(index)));
      });
      if ([...select.options].some(option => option.value === old)) {
        select.value = old;
      }
    }
  }

  function syncOutputs() {
    $("st-intensity-out").textContent = settings.intensity + "%";
    $("st-dark-out").textContent = settings.wallpaper.dark + "%";
    $("st-blur-out").textContent = settings.wallpaper.blur + " px";
    $("st-saturation-out").textContent = settings.wallpaper.saturation + "%";
    $("st-radius-out").textContent = settings.theme.radius + " px";
    $("st-opacity-out").textContent = settings.theme.opacity + "%";
  }

  function syncControls() {
    $("st-effect").value = settings.effect;
    $("st-intensity").value = settings.intensity;
    $("st-wall-enabled").checked = settings.wallpaper.enabled;
    $("st-dark").value = settings.wallpaper.dark;
    $("st-blur").value = settings.wallpaper.blur;
    $("st-saturation").value = settings.wallpaper.saturation;
    $("st-position").value = settings.wallpaper.position;
    $("st-fit").value = settings.wallpaper.fit;
    $("st-custom").checked = settings.custom;
    $("st-theme-name").value = settings.theme.name;
    $("st-accent").value = settings.theme.accent;
    $("st-background").value = settings.theme.background;
    $("st-radius").value = settings.theme.radius;
    $("st-opacity").value = settings.theme.opacity;
    $("st-title").value = settings.welcome.title;
    $("st-subtitle").value = settings.welcome.subtitle;
    $("st-clock").checked = settings.welcome.clock;
    settings.welcome.quick.forEach((item, index) => {
      $("st-quick-label-" + index).value = item.label;
      $("st-quick-prompt-" + index).value = item.prompt;
    });
    syncPresets();
    syncOutputs();
  }

  function bind(id, event, action) {
    $(id).addEventListener(event, e => {
      action(e.target);
      syncOutputs();
      saveSoon();
    });
  }

  bind("st-effect", "change", element => {
    settings.effect = element.value;
    createParticles();
    applyScene();
    restartAnimation();
  });
  bind("st-intensity", "input", element => {
    settings.intensity = Number(element.value);
    createParticles();
    applyScene();
    restartAnimation();
  });

  for (const [id, property] of [
    ["st-dark", "dark"], ["st-blur", "blur"], ["st-saturation", "saturation"]
  ]) {
    bind(id, "input", element => {
      settings.wallpaper[property] = Number(element.value);
      applyScene();
    });
  }
  for (const [id, property] of [
    ["st-position", "position"], ["st-fit", "fit"]
  ]) {
    bind(id, "change", element => {
      settings.wallpaper[property] = element.value;
      applyScene();
    });
  }
  bind("st-wall-enabled", "change", element => {
    settings.wallpaper.enabled = element.checked;
    applyScene();
    if (element.checked && !wallpaperURL) {
      status("Сначала загрузите изображение для обоев.");
    }
  });

  bind("st-custom", "change", element => {
    settings.custom = element.checked;
    applyTheme();
    restartAnimation();
  });
  bind("st-theme-name", "input", element => {
    settings.theme.name = element.value;
  });

  for (const [id, property, numeric] of [
    ["st-accent", "accent", false],
    ["st-background", "background", false],
    ["st-radius", "radius", true],
    ["st-opacity", "opacity", true]
  ]) {
    bind(id, "input", element => {
      settings.theme[property] = numeric ? Number(element.value) : element.value;
      settings.custom = true;
      $("st-custom").checked = true;
      applyTheme();
      restartAnimation();
    });
  }

  for (const [id, property] of [
    ["st-title", "title"], ["st-subtitle", "subtitle"]
  ]) {
    bind(id, "input", element => {
      settings.welcome[property] = element.value;
      renderWelcome(true);
    });
  }
  bind("st-clock", "change", element => {
    settings.welcome.clock = element.checked;
    renderWelcome(true);
  });
  settings.welcome.quick.forEach((item, index) => {
    bind("st-quick-label-" + index, "input", element => {
      item.label = element.value;
      renderWelcome(true);
    });
    bind("st-quick-prompt-" + index, "input", element => {
      item.prompt = element.value;
      renderWelcome(true);
    });
  });

  $("st-theme-save").onclick = () => {
    const candidate = themeValues(settings.theme);
    candidate.name = candidate.name.trim() || "Моя тема";
    const index = settings.presets.findIndex(item => item.name === candidate.name);
    if (index >= 0) {
      if (!confirm("Заменить сохранённую тему «" + candidate.name + "»?")) return;
      settings.presets[index] = candidate;
    } else {
      if (settings.presets.length >= 24) {
        return status("Предел — 24 темы. Удалите ненужную перед сохранением.");
      }
      settings.presets.push(candidate);
    }
    syncPresets();
    saveNow();
    status("Тема сохранена: " + candidate.name);
  };

  $("st-preset-use").onclick = () => {
    const value = $("st-presets").value;
    const preset = value !== "" ? settings.presets[Number(value)] : null;
    if (!preset) return;
    settings.theme = clone(preset);
    settings.custom = true;
    applyTheme();
    syncControls();
    restartAnimation();
    saveNow();
    status("Применена тема: " + preset.name);
  };

  $("st-preset-delete").onclick = () => {
    const value = $("st-presets").value;
    if (value === "" || !settings.presets[Number(value)]) return;
    if (!confirm("Удалить выбранную сохранённую тему?")) return;
    settings.presets.splice(Number(value), 1);
    syncPresets();
    saveNow();
  };

  $("st-theme-export").onclick = () => {
    const data = {
      format:"local-chat-theme",
      version:1,
      theme:themeValues(settings.theme)
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type:"application/json"
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "chat-theme.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  $("st-theme-import").onclick = () => $("st-theme-file").click();
  $("st-theme-file").onchange = async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 65536) throw new Error("Файл темы больше 64 КиБ.");
      const data = JSON.parse(await file.text());
      if (
        !data || data.format !== "local-chat-theme" || data.version !== 1 ||
        !data.theme || typeof data.theme !== "object"
      ) {
        throw new Error("Это не поддерживаемый JSON темы.");
      }
      if (
        !hex(data.theme.accent, "") ||
        !hex(data.theme.background, "") ||
        typeof data.theme.name !== "string" ||
        typeof data.theme.radius !== "number" ||
        typeof data.theme.opacity !== "number" ||
        !Number.isFinite(data.theme.radius) ||
        !Number.isFinite(data.theme.opacity)
      ) {
        throw new Error("В теме неверные цвета или параметры.");
      }
      settings.theme = themeValues(data.theme);
      settings.custom = true;
      applyTheme();
      syncControls();
      restartAnimation();
      saveNow();
      status(
        "Импортированная тема применена. " +
        "Чтобы добавить её в список, нажмите «Сохранить под этим названием»."
      );
    } catch (error) {
      status("Импорт: " + (error.message || String(error)));
    }
  };

  /* Палитра из обоев: локальная выборка пикселей, без внешнего API. */
  let proposedPalette = null;

  $("st-palette").onclick = async () => {
    if (!wallpaperURL || wallpaperBusy) {
      return status("Сначала загрузите обои.");
    }
    lockWallpaper(true);
    try {
      const image = await imageFromURL(wallpaperURL);
      const temp = document.createElement("canvas");
      temp.width = temp.height = 48;
      const context = temp.getContext("2d");
      if (!context) throw new Error("Canvas недоступен.");
      context.drawImage(image, 0, 0, 48, 48);
      const pixels = context.getImageData(0, 0, 48, 48).data;
      const buckets = new Map();
      const average = [0, 0, 0];
      let total = 0;

      for (let index=0; index<pixels.length; index+=4) {
        if (pixels[index + 3] < 128) continue;
        const channels = [pixels[index], pixels[index+1], pixels[index+2]];
        channels.forEach((value, n) => { average[n] += value; });
        total++;

        const maximum = Math.max(...channels);
        const minimum = Math.min(...channels);
        if (maximum < 45 || minimum > 235) continue;
        const key = channels.map(value => Math.floor(value / 32)).join(",");
        const bucket = buckets.get(key) || {count:0, sum:[0,0,0], score:0};
        bucket.count++;
        channels.forEach((value, n) => { bucket.sum[n] += value; });
        bucket.score += 1 + (maximum - minimum) / 48;
        buckets.set(key, bucket);
      }

      if (!total) throw new Error("Изображение полностью прозрачное.");

      const dominant = [...buckets.values()].sort((a,b) => b.score - a.score)[0];
      const accent = dominant
        ? toHex(dominant.sum.map(value => value / dominant.count))
        : "#a5bfff";
      const averageColor = toHex(average.map(value => value / total));
      const background = mix(averageColor, "#080d16", .80);

      proposedPalette = {
        background,
        accent:readable(accent, mix(background, "#ffffff", .065))
      };
      $("st-preview-bg").style.background = proposedPalette.background;
      $("st-preview-accent").style.background = proposedPalette.accent;
      $("st-palette-preview").hidden = false;
      status("Палитра подготовлена. Она не изменится до нажатия «Применить».");
    } catch (error) {
      status(error.message || String(error));
    } finally {
      lockWallpaper(false);
    }
  };

  $("st-palette-apply").onclick = () => {
    if (!proposedPalette) return;
    settings.theme.background = proposedPalette.background;
    settings.theme.accent = proposedPalette.accent;
    settings.custom = true;
    applyTheme();
    syncControls();
    restartAnimation();
    saveNow();
    status("Палитра из обоев применена.");
  };

  button.onclick = () => {
    syncControls();
    switchTab(selectedTab);
    modal.hidden = false;
    $("studioClose").focus();
  };

  window.addEventListener("pagehide", () => {
    saveNow();
    cancelAnimationFrame(frame);
  });
  window.addEventListener("pageshow", restartAnimation);

  // Сначала показываем интерфейс; IndexedDB читается асинхронно.
  syncControls();
  switchTab(selectedTab);
  applyTheme();
  applyScene();
  renderWelcome();
  resizeScene();
  status(storageWarning || "Все настройки этой студии остаются в браузере.");

  lockWallpaper(true);
  asset("get").then(blob => {
    if (blob instanceof Blob) setWallpaper(blob);
    else if (settings.wallpaper.enabled) {
      status("Сохранённые обои не найдены. Загрузите изображение заново.");
    }
  }).catch(error => {
    status(
      "Локальное хранилище обоев недоступно: " +
      (error.message || String(error)) +
      ". Темы, стартовый экран и атмосфера продолжают работать."
    );
  }).finally(() => lockWallpaper(false));
})();
