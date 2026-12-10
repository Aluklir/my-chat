(function () {
  "use strict";

  const storageKey = "local-chat-appearance-v1";
  const root = document.documentElement;
  const settings = window.localChatAppearance || {
    theme: "obsidian",
    motion: true,
    glass: true,
    compact: false
  };

  const themes = [
    {
      id: "obsidian",
      name: "Обсидиан",
      description: "Матовый графит и холодное серебро.",
      colors: ["#101216", "#1c2028", "#303e55", "#b7c9ee"]
    },
    {
      id: "aurora",
      name: "Северное сияние",
      description: "Глубокий синий, бирюза и мягкое свечение.",
      colors: ["#09141d", "#122634", "#234b56", "#8de2d3"]
    },
    {
      id: "amber",
      name: "Янтарный кабинет",
      description: "Тёплое дерево, латунь и кремовый текст.",
      colors: ["#191511", "#2b241d", "#4b3b28", "#e3b876"]
    },
    {
      id: "paper",
      name: "Бумага",
      description: "Светлая спокойная тема без яркого белого.",
      colors: ["#f5f3ee", "#eae7df", "#dce6ee", "#345f88"]
    },
    {
      id: "neon",
      name: "Неоновый дождь",
      description: "Ночной фиолетовый с розовыми и синими акцентами.",
      colors: ["#11101c", "#221d33", "#453059", "#d7adfa"]
    }
  ];

  const header = document.querySelector("main > header");
  const settingsButton = document.querySelector("#settingsButton");

  if (!header || document.querySelector("#appearanceButton")) return;

  const button = document.createElement("button");
  button.id = "appearanceButton";
  button.type = "button";
  button.textContent = "Оформление";
  button.title = "Темы, анимация и плотность интерфейса";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-controls", "appearanceModal");

  button.hidden = true;
  header.appendChild(button);

  const modal = document.createElement("div");
  modal.id = "appearanceModal";
  modal.className = "modal";
  modal.hidden = true;
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "appearanceTitle");

  modal.innerHTML = `
    <div class="card">
      <div class="row">
        <h3 id="appearanceTitle">Оформление</h3>
        <div class="spacer"></div>
        <button type="button" data-close="appearanceModal">
          Закрыть
        </button>
      </div>

      <p class="appearance-description">
        Изменения видны сразу. Текст, файлы и настройки моделей
        остаются без изменений.
      </p>

      <div class="theme-grid" id="appearanceThemes"></div>

      <div class="appearance-options">
        <label class="appearance-toggle">
          <span>
            Живое оформление
            <small>
              Плавный фон, появление сообщений и переходы.
            </small>
          </span>
          <input id="appearanceMotion" type="checkbox">
        </label>

        <label class="appearance-toggle">
          <span>
            Матовое стекло
            <small>
              Лёгкая прозрачность панели ввода и верхней панели.
            </small>
          </span>
          <input id="appearanceGlass" type="checkbox">
        </label>

        <label class="appearance-toggle">
          <span>
            Компактный режим
            <small>
              Меньше отступов, больше переписки на экране.
            </small>
          </span>
          <input id="appearanceCompact" type="checkbox">
        </label>
      </div>

      <div id="appearanceMessage" role="status"></div>
    </div>
  `;

  document.body.appendChild(modal);

  const grid = modal.querySelector("#appearanceThemes");
  const message = modal.querySelector("#appearanceMessage");
  const motion = modal.querySelector("#appearanceMotion");
  const glass = modal.querySelector("#appearanceGlass");
  const compact = modal.querySelector("#appearanceCompact");
  const reducedMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  );

  let storageFailed = false;

  function updateMessage() {
    const parts = [];

    if (storageFailed) {
      parts.push(
        "Браузер запретил сохранение. Оформление действует до перезагрузки."
      );
    } else {
      parts.push(
        "Настройки сохраняются в этом браузере для текущего адреса чата."
      );
    }

    if (reducedMotion.matches) {
      parts.push(
        "В системе включено уменьшение движения: анимация отключена."
      );
    }

    message.textContent = parts.join(" ");
  }

  function apply(save) {
    root.dataset.theme = settings.theme;
    root.dataset.motion = settings.motion ? "on" : "off";
    root.dataset.glass = settings.glass ? "on" : "off";
    root.dataset.density = settings.compact ? "compact" : "normal";

    motion.checked = settings.motion;
    glass.checked = settings.glass;
    compact.checked = settings.compact;

    for (const choice of grid.querySelectorAll("[data-theme-choice]")) {
      choice.setAttribute(
        "aria-pressed",
        String(choice.dataset.themeChoice === settings.theme)
      );
    }

    if (save) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(settings));
        storageFailed = false;
      } catch (_) {
        storageFailed = true;
      }
    }

    updateMessage();
  }

  for (const theme of themes) {
    const choice = document.createElement("button");
    choice.type = "button";
    choice.className = "theme-choice";
    choice.dataset.themeChoice = theme.id;
    choice.setAttribute("aria-pressed", "false");

    const sample = document.createElement("span");
    sample.className = "theme-sample";
    sample.setAttribute("aria-hidden", "true");
    sample.style.setProperty("--sample-bg", theme.colors[0]);
    sample.style.setProperty("--sample-side", theme.colors[1]);
    sample.style.setProperty("--sample-panel", theme.colors[2]);
    sample.style.setProperty("--sample-accent", theme.colors[3]);

    for (const className of [
      "theme-sample-line",
      "theme-sample-line second"
    ]) {
      const line = document.createElement("span");
      line.className = className;
      sample.appendChild(line);
    }

    const name = document.createElement("strong");
    name.textContent = theme.name;

    const description = document.createElement("small");
    description.textContent = theme.description;

    choice.append(sample, name, description);

    choice.onclick = () => {
      settings.theme = theme.id;
      apply(true);
    };

    grid.appendChild(choice);
  }

  motion.onchange = () => {
    settings.motion = motion.checked;
    apply(true);
  };

  glass.onchange = () => {
    settings.glass = glass.checked;
    apply(true);
  };

  compact.onchange = () => {
    settings.compact = compact.checked;
    apply(true);
  };

  button.onclick = () => {
    apply(false);
    modal.hidden = false;

    const selected = grid.querySelector('[aria-pressed="true"]');
    if (selected) selected.focus();
  };

  function closeAppearance() {
    modal.hidden = true;
    settingsButton.focus();
  }

  modal.addEventListener("click", event => {
    if (
      event.target === modal ||
      event.target.closest('[data-close="appearanceModal"]')
    ) {
      closeAppearance();
    }
  });

  modal.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeAppearance();
      return;
    }

    if (event.key !== "Tab") return;

    const controls = Array.from(
      modal.querySelectorAll("button, input, select, textarea, a[href]")
    ).filter(element => !element.disabled && element.offsetParent !== null);

    if (!controls.length) return;

    const first = controls[0];
    const last = controls[controls.length - 1];

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  if (reducedMotion.addEventListener) {
    reducedMotion.addEventListener("change", updateMessage);
  } else if (reducedMotion.addListener) {
    reducedMotion.addListener(updateMessage);
  }

  /* -------------------------------------------------------
     Анимация только новых сообщений.

     Исходный чат полностью перерисовывает сообщения при SSE.
     Поэтому обычная CSS-анимация на .message заставила бы
     весь разговор мигать при каждом фрагменте ответа.
     ------------------------------------------------------- */

  const messages = document.querySelector("#messages");
  let lastChatId = null;
  let previousCount = 0;

  function observeMessages() {
    if (!messages) return;

    // state объявлен в исходном скрипте чата.
    const current = typeof state !== "undefined" ? state.current : null;
    if (!current) return;

    const count = Array.isArray(current.messages)
      ? current.messages.length : 0;

    if (current.id !== lastChatId) {
      lastChatId = current.id;
      previousCount = count;
      return;
    }

    const children = Array.from(messages.children).filter(
      element => element.classList.contains("message")
    );

    if (
      count > previousCount &&
      settings.motion &&
      !reducedMotion.matches
    ) {
      for (let index = previousCount; index < children.length; index++) {
        children[index].classList.add("theme-message-enter");
      }
    }

    previousCount = count;
  }

  if (messages) {
    const observer = new MutationObserver(observeMessages);
    observer.observe(messages, {childList: true});
    observeMessages();
  }

  apply(false);
})();
