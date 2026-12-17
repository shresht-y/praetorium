import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { agentProfile } from "../test/fakeEngine.ts";
import { Avatar } from "./Avatar.tsx";

describe("an agent's avatar", () => {
  test("a profile with an image shows it, from /files, in a ring of its color", () => {
    const finch = agentProfile("Finch", {
      title: "Vault maintainer",
      color: "#f5a623",
      avatar: "Agents/avatars/finch.png",
    });
    const { container } = render(<Avatar name="Finch" profile={finch} />);
    const avatar = screen.getByRole("img", { name: "Finch, Vault maintainer" });
    expect(avatar.className).toContain("avatar-image");
    expect(avatar.style.borderColor).toBe("rgb(245, 166, 35)");
    const image = container.querySelector("img");
    expect(image?.getAttribute("src")).toBe("/files/Agents/avatars/finch.png");
    expect(image?.getAttribute("alt")).toBe(""); // the label is on the avatar, said once
  });

  test("without a profile, an initials badge in a color derived from the name", () => {
    render(<Avatar name="Moss Green" profile={null} />);
    const badge = screen.getByRole("img", { name: "Moss Green" });
    expect(badge.className).toContain("avatar-badge");
    expect(badge.textContent).toBe("MG");
    expect(badge.style.backgroundColor).toMatch(/^var\(--color-badge-[0-7]\)$/);
  });

  test("a profile without an image is a badge in the profile's color, with readable letters", () => {
    render(
      <>
        <Avatar
          name="Iris"
          profile={agentProfile("Iris", { color: "#1a237e" })}
        />
        <Avatar
          name="Tide"
          profile={agentProfile("Tide", { color: "#f5a623" })}
        />
      </>,
    );
    const iris = screen.getByRole("img", { name: "Iris" });
    expect(iris.textContent).toBe("I");
    expect(iris.style.backgroundColor).toBe("rgb(26, 35, 126)");
    expect(iris.style.color).toBe("var(--color-text)");
    expect(screen.getByRole("img", { name: "Tide" }).style.color).toBe(
      "var(--color-on-accent)",
    );
  });

  test("an image that won't load becomes the badge", () => {
    const { container } = render(
      <Avatar
        name="Finch"
        profile={agentProfile("Finch", { avatar: "Agents/gone.png" })}
      />,
    );
    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    fireEvent.error(image as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Finch" }).textContent).toBe("F");
  });

  test("L3: the image's URL carries its version, and an image that failed is tried again under a new one", () => {
    const at = (version: string) =>
      agentProfile("Finch", {
        avatar: "Agents/avatars/finch.png",
        avatar_version: version,
      });
    const { container, rerender } = render(
      <Avatar name="Finch" profile={at("1-a")} />,
    );
    const first = container.querySelector("img");
    expect(first?.getAttribute("src")).toBe(
      "/files/Agents/avatars/finch.png?v=1-a",
    );
    fireEvent.error(first as HTMLImageElement); // caught half-copied, say
    expect(container.querySelector("img")).toBeNull();
    rerender(<Avatar name="Finch" profile={at("2-b")} />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/files/Agents/avatars/finch.png?v=2-b",
    );
  });

  test("L5: a profile found by role lends its color, not its image or letters, and says so", () => {
    const finch = agentProfile("Finch", {
      title: "Vault maintainer",
      color: "#1a237e",
      avatar: "Agents/avatars/finch.png",
    });
    const { container } = render(
      <Avatar name="vault" profile={finch} by="role" />,
    );
    expect(container.querySelector("img")).toBeNull();
    const badge = screen.getByRole("img", {
      name: "vault, matched by role: Finch",
    });
    expect(badge.textContent).toBe("V");
    expect(badge.className).toContain("avatar-by-role");
    expect(badge.style.backgroundColor).toBe("rgb(26, 35, 126)");
  });

  test("L6: beside a written name the avatar is hidden from screen readers, and keeps its tooltip", () => {
    const { container } = render(
      <Avatar
        name="Finch"
        profile={agentProfile("Finch", { title: "Vault maintainer" })}
        decorative
      />,
    );
    expect(screen.queryByRole("img")).toBeNull();
    const avatar = container.querySelector(".avatar");
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
    expect(avatar?.getAttribute("title")).toBe("Finch, Vault maintainer");
  });

  test("a color that isn't hex is not used", () => {
    render(
      <Avatar
        name="Finch"
        profile={agentProfile("Finch", { color: "url(https://example.com/x)" })}
      />,
    );
    expect(
      screen.getByRole("img", { name: "Finch" }).style.backgroundColor,
    ).toMatch(/^var\(--color-badge-/);
  });
});
