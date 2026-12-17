// Praetorium's mark (Task 3d): a neuron, for a hub that watches the fleet's memory. A cell body in the accent color,
// forked dendrites and one axon ending in two terminals, drawn in the current text color. public/favicon.svg is the
// same drawing, all in the accent (a tab bar may be light or dark).

/** The mark, `size` pixels square. With a `label` it is an image of that name; without, screen readers skip it. */
export function Mark({
  size,
  className,
  label,
}: {
  size: number;
  className?: string;
  label?: string;
}) {
  const a11y =
    label === undefined
      ? { "aria-hidden": true }
      : { role: "img", "aria-label": label };
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...a11y}
    >
      <path d="M9 5.8V2.5M9 4.2l2.4-1.6M5.8 9H2.5M4.2 9 2.6 11.4M11.4 6.6l3-2.6M6.6 11.4l-2.6 3" />
      <path d="M11.4 11.4 17 17M17 17l3 .4M17 17l.4 3" />
      <circle className="mark-soma" cx="9" cy="9" r="3.3" stroke="none" />
      <circle cx="20.6" cy="17.5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="17.5" cy="20.6" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}
