import { createApp } from "vue";
import App from "./App.vue";
import SessionPage from "./SessionPage.vue";
import { installDemoNetwork, isDemo } from "./demo";
import "@tabler/icons-webfont/dist/tabler-icons.css";
import "./style.css";

if (isDemo) installDemoNetwork();
const session = location.pathname.match(/^\/s\/([^/]+)\/?$/);
if (session) createApp(SessionPage, { id: decodeURIComponent(session[1]) }).mount("#app");
else createApp(App).mount("#app");
