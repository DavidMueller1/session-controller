import { createApp } from "vue";
import App from "./App.vue";
import SessionPage from "./SessionPage.vue";
import { installDemoNetwork, isDemo } from "./demo";
import "@tabler/icons-webfont/dist/tabler-icons.css";
import "./style.css";
import { applyTheme, loadTheme } from "./theme";

if (isDemo) installDemoNetwork();
applyTheme();
// your colours before the first paint, so the board doesn't flash in the defaults
void Promise.race([loadTheme(), new Promise((r) => setTimeout(r, 400))]).then(() => {
  const session = location.pathname.match(/^\/s\/([^/]+)\/?$/);
  if (session) createApp(SessionPage, { id: decodeURIComponent(session[1]) }).mount("#app");
  else createApp(App).mount("#app");
});
