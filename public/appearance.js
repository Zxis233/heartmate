(() => {
  const system = matchMedia("(prefers-color-scheme: dark)");
  const key = "heartmate.appearance";
  function apply() {
    const setting = localStorage.getItem(key) || "dark";
    const theme =
      setting === "system" ? (system.matches ? "dark" : "light") : setting;
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "dark" ? "#1e1419" : "#ffffff");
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
      select.value = localStorage.getItem(key) || "dark";
    };
    sync();
    window.addEventListener("appearancechange", sync);
    select.onchange = () => {
      localStorage.setItem(key, select.value);
      apply();
    };
  });
})();
