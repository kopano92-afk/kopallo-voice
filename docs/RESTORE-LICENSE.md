# Putting the open-source licence back

Kopallo Voice is all rights reserved for now (Copyright (c) 2026 Kopano Kheswa). The GPL-3.0 licence was taken off on 18 December 2026 and will go back before the Twilio Voice AI Hackathon submission, whose rules need a public repository with an open-source licence. The deadline is 25 January 2027, 5:00 PM Pacific (26 January, 3:00 AM in Johannesburg).

The full GPL-3.0 text is kept in this repository's history, in commit `8adb1f7`.

## Steps

From the repository folder on your Mac:

```bash
git show 8adb1f7:LICENSE > LICENSE
```

Then:

1. **package.json**: change `"license": "UNLICENSED"` to `"license": "GPL-3.0-only"`.
2. **package-lock.json**: the same change in the first `"license"` line (the one under `"name": "kopallo-voice"`).
3. **README.md**: in the **Licence** section, replace both paragraphs with `GPL-3.0. See LICENSE. Copyright (c) 2026 Kopano Kheswa.`, and change the line under the title from "All rights reserved." to "Licensed under GPL-3.0."
4. **docs/SUBMISSION.md**: in the checklist line about the licence, delete the sentence that says the licence is off for now.

```bash
git add LICENSE package.json package-lock.json README.md docs/SUBMISSION.md
git commit -m "Put the GPL-3.0 licence back for the hackathon submission"
git push
```

If you'd rather not use the terminal, GitHub can do it too: **Add file** → **Create new file**, name it `LICENSE`, press **Choose a license template**, pick **GNU General Public License v3.0**, and commit. Then edit the four files above on GitHub.
