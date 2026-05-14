import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { Card, CardHeader, CardTitle, CardContent } from "../components/ui/primitives";
import { Panel, PanelHeader } from "../components/ui/Panel";

test("Card has border-2, shadow-brut, no rounded", () => {
  const { container } = render(<Card>x</Card>);
  const div = container.firstElementChild as HTMLElement;
  expect(div.className).toContain("border-2");
  expect(div.className).toContain("shadow-brut");
  expect(div.className).not.toContain("rounded");
});

test("CardHeader / CardTitle / CardContent render their children", () => {
  const { getByText } = render(
    <Card>
      <CardHeader>
        <CardTitle>Title</CardTitle>
      </CardHeader>
      <CardContent>Body</CardContent>
    </Card>,
  );
  expect(getByText("Title")).toBeTruthy();
  expect(getByText("Body")).toBeTruthy();
});

test("Panel uses shadow-brut-lg", () => {
  const { container } = render(<Panel>x</Panel>);
  const div = container.firstElementChild as HTMLElement;
  expect(div.className).toContain("shadow-brut-lg");
  expect(div.className).toContain("border-2");
});

test("PanelHeader renders title + action", () => {
  const { getByText } = render(
    <PanelHeader title="Hello" action={<button>Act</button>} />,
  );
  expect(getByText("Hello")).toBeTruthy();
  expect(getByText("Act")).toBeTruthy();
});
