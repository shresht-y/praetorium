// Mermaid's ELK layout is left out of the build (Task 3e): elkjs is EPL-2.0 or GPL-3.0, not a licence the bundle may
// ship (scripts/check-licences.ts), and 1.5 MB. Vite puts this module where Mermaid imports elkjs (vite.config.ts).
// Mermaid 12 makes ELK its default, so diagram.ts names dagre instead; a diagram that asks for `layout: elk` itself
// shows this under its code.
export const NO_ELK = "Praetorium doesn't include the ELK layout: leave out `layout: elk` to use dagre";

export default class ELK {
  layout(): Promise<never> {
    return Promise.reject(new Error(NO_ELK));
  }
}
