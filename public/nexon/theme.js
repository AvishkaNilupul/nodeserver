try {
  const theme = localStorage.getItem("theme");
  if (
    theme === "dark" ||
    (!theme && matchMedia("(prefers-color-scheme: dark)").matches)
  ) {
    document.documentElement.setAttribute("data-theme", "dark");
  }
} catch {}
