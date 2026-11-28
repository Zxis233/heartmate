(() => {
  const system = matchMedia("(prefers-color-scheme: dark)");
  const key = "heartmate.appearance";
  function apply() {
    const setting = localStorage.getItem(key) || "system";
    document.documentElement.dataset.theme =
      setting === "system" ? (system.matches ? "dark" : "light") : setting;
    window.dispatchEvent(new Event("appearancechange"));
  }
  apply();
  system.addEventListener("change", apply);
  window.addEventListener("storage", (event) => {
    if (event.key === key) apply();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const select = document.querySelector("#appearance");
    const sync = () => {
      select.value = localStorage.getItem(key) || "system";
    };
    sync();
    window.addEventListener("appearancechange", sync);
    select.onchange = () => {
      localStorage.setItem(key, select.value);
      apply();
    };
  });
})();
