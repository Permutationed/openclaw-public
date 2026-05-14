import { test, expect } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { InviteCard } from "@/components/channels/linkedin/InviteCard";

const eighteenDaysAgo = new Date(Date.now() - 18 * 86400000).toISOString();

test("InviteCard renders avatar as anchor to profileUrl with target=_blank", () => {
  const { container } = render(
    <InviteCard
      target={{
        slug: "vc-april",
        name: "Samantha Reyes",
        profileUrl: "https://www.linkedin.com/in/samantha-reyes-clinops",
        role: "VP ClinOps · Genoptyx",
        lastStatus: "pending",
        firstSeenPendingAt: eighteenDaysAgo,
      }}
      onWithdraw={() => {}}
    />,
  );
  const html = container.innerHTML;
  expect(html).toContain(
    'href="https://www.linkedin.com/in/samantha-reyes-clinops"',
  );
  expect(html).toContain('target="_blank"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain("18d");
  expect(html).toContain("Samantha Reyes");
  expect(html).toContain("VP ClinOps");
});

test("InviteCard pending status shows Withdraw action", () => {
  const calls: string[] = [];
  const { getByText } = render(
    <InviteCard
      target={{
        slug: "vc-april",
        name: "Pending Person",
        profileUrl: "https://www.linkedin.com/in/pending-person",
        lastStatus: "pending",
        firstSeenPendingAt: eighteenDaysAgo,
      }}
      onWithdraw={(profileUrl) => calls.push(profileUrl)}
    />,
  );
  fireEvent.click(getByText(/withdraw/i));
  expect(calls).toEqual(["https://www.linkedin.com/in/pending-person"]);
});

test("InviteCard accepted status shows DM action and no withdraw", () => {
  const { container, getByText } = render(
    <InviteCard
      target={{
        slug: "vc-april",
        name: "Accepted Person",
        profileUrl: "https://www.linkedin.com/in/accepted-person",
        lastStatus: "accepted",
      }}
      onDM={() => {}}
    />,
  );
  expect(getByText(/dm/i)).toBeDefined();
  expect(container.querySelector('button[data-action="withdraw"]')).toBeNull();
});

test("InviteCard withdrawn status shows Resend action and no withdraw", () => {
  const { container, getByText } = render(
    <InviteCard
      target={{
        slug: "vc-april",
        name: "Withdrawn Person",
        profileUrl: "https://www.linkedin.com/in/withdrawn-person",
        lastStatus: "withdrawn",
      }}
    />,
  );
  expect(getByText(/resend/i)).toBeDefined();
  expect(container.querySelector('button[data-action="withdraw"]')).toBeNull();
});
