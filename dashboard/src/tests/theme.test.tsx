import { test, expect, beforeEach } from "bun:test";
import { render, screen, act } from "@testing-library/react";
import { ThemeProvider, useTheme } from "../lib/theme";

function Probe() {
  const { theme, setTheme } = useTheme();
  return (
    <div>
      <span data-testid="t">{theme}</span>
      <button onClick={() => setTheme("c")}>to-c</button>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

test("defaults to B and writes data-theme to <html>", () => {
  render(<ThemeProvider><Probe /></ThemeProvider>);
  expect(screen.getByTestId("t").textContent).toBe("b");
  expect(document.documentElement.getAttribute("data-theme")).toBe("b");
});

test("setTheme persists and updates the html attribute", () => {
  render(<ThemeProvider><Probe /></ThemeProvider>);
  act(() => { screen.getByText("to-c").click(); });
  expect(screen.getByTestId("t").textContent).toBe("c");
  expect(document.documentElement.getAttribute("data-theme")).toBe("c");
  expect(localStorage.getItem("openclaw-theme")).toBe("c");
});

test("rehydrates from localStorage", () => {
  localStorage.setItem("openclaw-theme", "c");
  document.documentElement.setAttribute("data-theme", "c"); // simulate inline script
  render(<ThemeProvider><Probe /></ThemeProvider>);
  expect(screen.getByTestId("t").textContent).toBe("c");
  expect(document.documentElement.getAttribute("data-theme")).toBe("c");
});

test("useTheme throws when used outside provider", () => {
  // Suppress React's expected error log for this test
  const orig = console.error;
  console.error = () => {};
  expect(() => render(<Probe />)).toThrow(/inside <ThemeProvider>/);
  console.error = orig;
});
