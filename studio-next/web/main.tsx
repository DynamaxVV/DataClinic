import { render } from "solid-js/web";
import "@web/styles/tokens.css";
import "@web/styles/app.css";
import App from "@web/App";

const root = document.getElementById("root");
if (root) {
  render(() => <App />, root);
}
