# Email drafts as message artifacts (design note)

**Problem.** A draft link in a reply was swapped for the review card in place, so the card split the sentence ("…sent:" + card + a stray "."). The card used a blue Send button and an envelope icon. The main chat cuts relayed replies to one line, so drafts never showed there.

**Extraction.** Before a reply renders, draft links are pulled out of its text (`extractMessageArtifacts`, `packages/shared/src/messageArtifacts.ts`).

- A link with descriptive words keeps them as plain text. A bare URL or a generic label ("here", "Open in Gmail") is removed.
- Punctuation left behind is cleaned up: a dangling colon, an empty "()", a line of only punctuation, or a "- **Draft:**" bullet with nothing after it.
- Code is left alone and duplicate drafts are merged. The matcher is a parameter, so other artifact types can use the same pass.

**Placement.** The reply text stays whole, and the cards follow it as their own block, in order, outside the speech bubble.

**Card.**

- A muted header: "Email draft · Gmail · account", with a status label on the right.
- To and Cc lines, then the subject in medium weight.
- The body is cut to 4 lines, with Show more / Show less.
- Actions: "Open in Gmail" as a neutral text link, Edit as an outline button, and Send as a neutral high-contrast button (foreground on background, no blue). Send still asks for confirmation, naming the recipients and subject.
- No decorative icons.

**States.**

- Loading: grey placeholder lines.
- Error: a short message with Retry.
- Not tracked: "Context isn't tracking this draft" with Open in Gmail and Check again.
- Pending: editable.
- Sent: "Sent" label, read-only.
- Deleted: "Deleted" label, body dimmed, no actions.

**Main chat.** Each draft in a one-line relayed reply shows as a compact row under that line: "Email draft · To … · Subject · status". Clicking the row expands the full card in place.

- Why a row rather than the full card: the main chat stays a short log, as the user asked, while every draft stays visible and one click from Send.
- A full card per relay would bring back the clutter the one-line summaries removed.
