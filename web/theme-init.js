/* Применяем тему до появления интерфейса, чтобы избежать вспышки. */
(function () {
  "use strict";

  const defaults = {
    theme: "obsidian",
    motion: true,
    glass: true,
    compact: false
  };

  const allowed = ["obsidian", "aurora", "amber", "paper", "neon"];
  let saved = {};

  try {
    saved = JSON.parse(
      localStorage.getItem("local-chat-appearance-v1") || "{}"
    );
  } catch (_) {}

  if (!saved || typeof saved !== "object") saved = {};

  const settings = {
    theme: allowed.includes(saved.theme) ? saved.theme : defaults.theme,
    motion: typeof saved.motion === "boolean"
      ? saved.motion : defaults.motion,
    glass: typeof saved.glass === "boolean"
      ? saved.glass : defaults.glass,
    compact: typeof saved.compact === "boolean"
      ? saved.compact : defaults.compact
  };

  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.dataset.motion = settings.motion ? "on" : "off";
  root.dataset.glass = settings.glass ? "on" : "off";
  root.dataset.density = settings.compact ? "compact" : "normal";

  window.localChatAppearance = settings;
})();
