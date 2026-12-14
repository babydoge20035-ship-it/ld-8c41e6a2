# Lecture Digest, web version

A YouTube link, a PDF, an audio or video file, or your notes in. A summary, key points,
flashcards, a quiz and the full transcript out. Runs entirely in the browser and talks straight
to Google's Gemini API.

## The key is yours, never the page's

This page is public source. A key written into it would be readable by anyone who opens it, so
there is none. Each person pastes their own Gemini API key once, it is kept in their own browser,
and the page uses that. "Forget key" removes it. A key comes from
https://aistudio.google.com/apikey.

## What it does

- **YouTube link**: Gemini reads the video from the URL. Nothing is downloaded, ever. The digest
  runs as a background job on Google's side and the page polls it, then the transcript does the
  same, asking only for the sound track.
- **PDF**: uploaded once, then read in parts of 100 pages and merged into one digest of the whole
  book. Books past 1000 pages are trimmed and the digest says what it covered.
- **Audio or video file**: uploaded once, digested in the background, then transcribed in windows
  (15 minutes of audio, 20 minutes of video) and joined in order. The transcript has its own tab,
  with a word count and a copy button, and says so plainly if Google cut an answer short.
- **Notes**: pasted text goes straight to the model.

## The daily counter

Google does not let a page read what is left of a free key's allowance, so the page counts what it
sends and shows it: "Requests sent today: 3 of 20". Each key keeps its own count, and the day
turns over at midnight Pacific time, which is when Google resets. Uploads and job status checks are
not counted because they do not spend the model allowance. Google's usage page is the authority.

## Known limits in a browser

- A long job keeps running on Google's side even when the tab is backgrounded, and the page picks
  it up again when it comes back. If iOS kills the tab completely, the result is lost to the page;
  the last finished digest is kept locally and offered again on the next visit.
- A very large recording uploads and digests fine, but a phone on a slow connection will take a
  while, and Safari can drop an upload that runs too long in the background.

## The shared key, and how to swap it

This page is built to work with no setup: it carries one shared Gemini key so a family member can open the link and use it. That key is **not in this repository**. It lives in one place:

**Settings -> Secrets and variables -> Actions -> `GEMINI_API_KEY`**

The deploy workflow (`.github/workflows/pages.yml`) reads that secret at build time, writes it into a generated `config.js` in the staged copy, and publishes that. The repository tree and its history never contain the key, and `config.js` is gitignored.

**To swap the key:** create a new key in Google AI Studio, then open that one secret, paste the new value, save, and re-run the workflow (Actions -> pages -> Run workflow). About a minute later the page is serving the new key. Nothing else needs editing.

**To turn the shared key off:** clear the secret and re-run. The page then asks each visitor for their own key and works exactly as before.

Anyone who can reach the page can read the key out of it, so treat it as public. The worst case is someone else spending the daily allowance on that key. Rotating takes a minute.

A visitor who pastes their own key in the page uses their own allowance instead; the count is kept per key, so the shared count and their count stay separate.
