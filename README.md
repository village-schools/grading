# Photo grading (offline teacher app)

The teacher page of the VSI Worksheets Program. It is a static page so that it opens with no
connection; the grading itself happens in the "Photo Grading" Apps Script project, which this
page calls by POST (file `Api.gs` there).

- `index.html` page and styles. The Apps Script web app address is set near the bottom.
- `app.js` everything the page does, including the queue kept on the phone.
- `sw.js` keeps these files on the phone so the app opens offline.
- `manifest.webmanifest`, `icon-*.png` let it be added to the home screen.

A teacher's personal link is this site's address with `?k=CODE` on the end.
To publish a change, commit it here. Phones pick it up the second time the app is opened.
There are no secrets in this repository: access is controlled by the codes in the Settings sheet.
