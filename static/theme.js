// Light or dark: the person's own choice if they made one, otherwise the device setting.
// Loaded in the page head so the right colours are there from the first moment.
const darkDevice = matchMedia("(prefers-color-scheme: dark)");

function applyTheme() {
  document.documentElement.dataset.theme = localStorage.getItem("theme") || (darkDevice.matches ? "dark" : "light");
}

function switchTheme() {
  const change = () => {
    localStorage.setItem("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    applyTheme();
  };
  // The new colours wipe across the page where the browser supports it (see style.css).
  if (document.startViewTransition) document.startViewTransition(change);
  else change();
}

applyTheme();
darkDevice.addEventListener("change", applyTheme);
addEventListener("DOMContentLoaded", () => document.getElementById("theme-button").addEventListener("click", switchTheme));
