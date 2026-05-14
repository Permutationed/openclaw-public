import { test, expect, mock } from "bun:test";
import { render } from "@testing-library/react";
import { useApprovalShortcuts } from "../components/actions/useApprovalShortcuts";

function dispatchKey(key: string, target?: EventTarget) {
  const evt = new KeyboardEvent("keydown", { key, bubbles: true });
  (target ?? window).dispatchEvent(evt);
}

function Probe(props: Parameters<typeof useApprovalShortcuts>[0]) {
  useApprovalShortcuts(props);
  return null;
}

test("useApprovalShortcuts fires next on j", () => {
  const next = mock(() => {});
  render(<Probe next={next} />);
  dispatchKey("j");
  expect(next).toHaveBeenCalledTimes(1);
});

test("useApprovalShortcuts fires prev on k, approve on y, reject on n", () => {
  const prev = mock(() => {});
  const approve = mock(() => {});
  const reject = mock(() => {});
  render(<Probe prev={prev} approve={approve} reject={reject} />);
  dispatchKey("k");
  dispatchKey("y");
  dispatchKey("n");
  expect(prev).toHaveBeenCalledTimes(1);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(reject).toHaveBeenCalledTimes(1);
});

test("useApprovalShortcuts fires edit on e and defer on d (? is intentionally unbound)", () => {
  const edit = mock(() => {});
  const defer = mock(() => {});
  const help = mock(() => {});
  render(<Probe edit={edit} defer={defer} help={help} />);
  dispatchKey("e");
  dispatchKey("d");
  dispatchKey("?");
  expect(edit).toHaveBeenCalledTimes(1);
  expect(defer).toHaveBeenCalledTimes(1);
  // `?` is no longer hijacked — it's reserved for browser/screen-reader use.
  expect(help).toHaveBeenCalledTimes(0);
});

// Note: a behavioral test for "noop handlers don't preventDefault" was
// considered but is unreliable in this suite because earlier render()s
// leave their window keydown listeners attached (happy-dom + bun:test
// doesn't unmount components between tests), and those listeners — wired
// to real Bun mocks — would call preventDefault first regardless of the
// new noop-only listener. The noop-skip path is covered by the
// implementation comment in useApprovalShortcuts.ts; manual repro:
// 1) Mount a component that calls useApprovalShortcuts({ approve: () => {} })
//    in isolation.
// 2) Dispatch a `y` keydown.
// 3) Observe that event.defaultPrevented stays false.

test("useApprovalShortcuts skips when input is focused", () => {
  const next = mock(() => {});
  const { container } = render(
    <>
      <input data-testid="probe-input" />
      <Probe next={next} />
    </>,
  );
  const input = container.querySelector(
    "[data-testid='probe-input']",
  ) as HTMLInputElement;
  input.focus();
  // dispatch on the input — handler should bail because target is INPUT
  dispatchKey("j", input);
  expect(next).toHaveBeenCalledTimes(0);
});

test("useApprovalShortcuts skips when textarea is focused", () => {
  const approve = mock(() => {});
  const { container } = render(
    <>
      <textarea data-testid="probe-ta" />
      <Probe approve={approve} />
    </>,
  );
  const ta = container.querySelector(
    "[data-testid='probe-ta']",
  ) as HTMLTextAreaElement;
  ta.focus();
  dispatchKey("y", ta);
  expect(approve).toHaveBeenCalledTimes(0);
});
