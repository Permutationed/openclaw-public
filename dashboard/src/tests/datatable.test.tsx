import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { DataTable } from "../components/ui/DataTable";

type Row = { name: string; count: number };

test("DataTable renders 1 header row + N body rows", () => {
  const rows: Row[] = [
    { name: "a", count: 1 },
    { name: "b", count: 2 },
    { name: "c", count: 3 },
  ];
  const { container } = render(
    <DataTable<Row>
      columns={[
        { key: "name", header: "Name" },
        { key: "count", header: "Count", align: "right" },
      ]}
      rows={rows}
    />,
  );
  const trs = container.querySelectorAll("tr");
  // 1 header + 3 body
  expect(trs.length).toBe(4);
  const tds = container.querySelectorAll("td");
  expect(tds.length).toBe(6);
  const ths = container.querySelectorAll("th");
  expect(ths.length).toBe(2);
});

test("DataTable applies hover bg-surface-2 on rows", () => {
  const { container } = render(
    <DataTable
      columns={[{ key: "x", header: "X" }]}
      rows={[{ x: "a" }]}
    />,
  );
  const tbodyTr = container.querySelector("tbody tr") as HTMLElement;
  expect(tbodyTr.className).toContain("hover:bg-surface-2");
});

test("DataTable supports custom render fn", () => {
  const { getByText } = render(
    <DataTable<Row>
      columns={[
        {
          key: "name",
          header: "Name",
          render: (row) => <strong>{row.name.toUpperCase()}</strong>,
        },
      ]}
      rows={[{ name: "abc", count: 0 }]}
    />,
  );
  expect(getByText("ABC")).toBeTruthy();
});
