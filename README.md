# Driver Whereabout — Setup Guide (no coding needed)

Two web pages, one database, all on free plans:

| Page | Who | What it does |
|---|---|---|
| `index.html` | Driver (phone) | Two big buttons: **ARRIVED** (snap odometer) and **REFUEL** (snap receipt). Photo, GPS and server time are recorded automatically; OCR fills in the number, driver taps **Send**. |
| `admin.html` | Management (laptop) | Map of last location, all logs with photos, **Mileage vs Claim** report with flags, key-location editor, car & fuel settings, **Download Excel**, live pop-up when a new log arrives. |

Services used (all free): **Supabase** (database + photo storage + logins), **GitHub Pages** (hosting), **EmailJS** (email alerts, optional).

Total time: about 45–60 minutes the first time.

---

## Step 1 — Create the database (Supabase)

1. Go to **supabase.com** → **Start your project** → sign up (GitHub or email).
2. **New project**
   - Name: `driver-log`
   - Database password: click *Generate*, save it somewhere safe
   - Region: **Southeast Asia (Singapore)**
   - Click **Create new project** and wait ~2 minutes.

## Step 2 — Run the setup script

1. Left menu → **SQL Editor** → **New query**.
2. Open `supabase-setup.sql` (in this folder) with Notepad, **select all, copy**, paste into the editor.
3. Click **Run**. You should see *Success. No rows returned*.

## Step 3 — Connect the website to the database

1. Left menu → **Project Settings** (gear) → **API** (may be called *API Keys* / *Data API*).
2. Copy the **Project URL** and the **anon public** key (newer dashboards call it the **publishable** key — either works). **Never** use the `service_role` / secret key.
3. Open `config.js` with Notepad and paste them in:
   ```js
   SUPABASE_URL: "https://abcdxyz.supabase.co",
   SUPABASE_ANON_KEY: "eyJhbGciOi....",
   ```
4. Save.
5. **Stop strangers from signing up:** Left menu → **Authentication** → **Sign In / Providers** (or *Settings*) → turn **OFF** "Allow new users to sign up" → Save.

## Step 4 — Create the two logins

1. **Authentication** → **Users** → **Add user** → **Create new user**.
   - Driver: their email + a simple password. Tick **Auto Confirm User**.
   - You (management): your company email + password. Tick **Auto Confirm User**.
2. Make yourself the admin and set names — **SQL Editor** → New query → paste, change the emails/names, **Run**:
   ```sql
   update public.profiles set role = 'admin', full_name = 'Firdaus (HCA)'
   where id = (select id from auth.users where email = 'YOUR.EMAIL@proton.com');

   update public.profiles set full_name = 'Driver Name'
   where id = (select id from auth.users where email = 'DRIVER.EMAIL@proton.com');
   ```

## Step 5 — Email alerts (optional, ~10 min)

1. Go to **emailjs.com** → sign up (free: 200 emails/month).
2. **Email Services** → **Add New Service** → choose **Gmail** (a personal Gmail as the *sender* is easiest; company Outlook often blocks outside apps) → connect → note the **Service ID**.
3. **Email Templates** → **Create New Template**:
   - **To Email:** `{{to_email}}`
   - **Subject:** `[Driver Log] {{log_type}} – {{location}}`
   - **Content:**
     ```
     {{driver_name}} logged a {{log_type}}.
     Time: {{log_time}}
     Location: {{location}}
     {{details}}
     Map: {{map_link}}
     ```
   - Save → note the **Template ID**.
4. **Account** → **General** → copy the **Public Key**.
5. Put all three in `config.js`:
   ```js
   EMAILJS_PUBLIC_KEY: "xxxx",
   EMAILJS_SERVICE_ID: "service_xxxx",
   EMAILJS_TEMPLATE_ID: "template_xxxx",
   ```
6. Later, in the management page → **Car & Settings**, type your company email under *Send email alerts to*.

## Step 6 — Put it online (GitHub Pages)

1. Sign up at **github.com**.
2. Top-right **+** → **New repository** → name `driver-log` → **Public** → **Create repository**.
3. Click **uploading an existing file** → drag in **everything in this folder**, including the `icons` folder → **Commit changes**.
4. Repository **Settings** → **Pages** → *Source*: **Deploy from a branch** → Branch **main**, folder **/(root)** → **Save**.
5. Wait 1–2 minutes. Your links:
   - Driver: `https://YOUR-GITHUB-NAME.github.io/driver-log/`
   - Management: `https://YOUR-GITHUB-NAME.github.io/driver-log/admin.html`

> Is it safe if the repository is public? Yes. Only code is there — no data. The anon key is designed to be public; the security rules in Step 2 mean a user can only see what their role allows, and only logged-in accounts you created can use it.

## Step 7 — Install on the driver's phone (Android)

1. On the driver's phone open the **driver link** in **Chrome**.
2. Sign in with the driver's email & password.
3. When asked, **Allow** Location and Camera. (If you missed it: Chrome ⋮ → Settings → Site settings → Location / Camera → allow the site.)
4. Chrome ⋮ menu → **Add to Home screen** / **Install app**. A "Driver Log" icon appears like a normal app.
5. Ask the driver to keep **GPS (Location) turned on** in the phone's quick settings.

## Step 8 — Set up management

Open the **management link** on your laptop and sign in.
1. **Car & Settings:** car model, plate, **average fuel use (L/100 km)**, **fuel price (RM/L)**, tolerance %, your alert email → Save.
2. **Key Locations:** click the map (or paste coordinates from Google Maps), give it a name (e.g. *PONSB Tg Malim*, *CoE*, hotel), choose a radius → Save. Logs within the radius are tagged with that name automatically.

## Step 9 — Test it (5 minutes)

- [ ] On the phone, tap **ARRIVED**, photograph any odometer → number appears → **Send** → green tick.
- [ ] Management page shows a pop-up and the log; **Photo** opens the picture; map shows the pin.
- [ ] Tap **REFUEL**, photograph a receipt → amount appears → **Send**.
- [ ] Email arrives (if Step 5 done).
- [ ] **Logs → Download Excel** opens in Excel with 3 sheets.
- [ ] **Mileage vs Claim** shows the month.

---

## How the "fool-proof" checks work

- **Photo must be fresh** — the app only accepts a picture taken in the last 5 minutes (camera opens directly; old gallery photos are rejected).
- **Server time** — the log time comes from the database server, not the phone. The phone's own time is stored too; if they differ by >10 min, the log shows a red **time?** badge.
- **GPS from the phone at that moment** — with accuracy in metres. Poor accuracy (>100 m) shows a badge.
- **OCR vs typed** — the app stores what OCR read *and* what the driver sent. If different, the log shows an **edited** badge so you can open the photo and check.
- **Odometer sanity** — readings that go backwards or jump more than 2,000 km are excluded from mileage and flagged as *odometer check*.

## Keeping the Excel copy in company cloud

At month end: **Logs → pick the month → Download Excel**, then save it to your OneDrive/SharePoint folder. The file has *Logs*, *Mileage vs Claim* and *Settings* sheets, all readable.

## Good to know

- **Supabase free projects pause after 7 days with no activity.** Daily use keeps it awake. If paused, log in to supabase.com and click *Restore*.
- **Free limits** are far above one driver: 500 MB database, 1 GB photo storage (each photo ~200–300 KB → ~4,000 photos), 50,000 users.
- **First OCR takes ~20–30 s** (downloads the reading engine once); later ones take a few seconds. OCR is a helper — the driver can always type the number.
- The website records location **only when the driver logs**. It cannot track the car continuously.
- **PDPA:** get the driver's written consent that their location is recorded at each log for petrol-claim and safety purposes.

## Updating the app later

Edit the file, upload it again to the GitHub repository (same name replaces it). If the driver's phone shows the old version, open `sw.js`, change `driver-log-v1` to `driver-log-v2`, and upload that too.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Setup needed" screen | `config.js` still has the placeholder URL/key (Step 3). |
| Sign-in failed | Check email/password; make sure **Auto Confirm User** was ticked (Step 4). |
| Management shows "No access" | Run the admin SQL in Step 4 with the exact email you sign in with. |
| Location failed | Turn on phone GPS; allow Location for the site in Chrome site settings. Indoors/basement GPS can be slow — tap *Retry location*. |
| Camera opens gallery instead | Use Chrome (not the Facebook/WhatsApp in-app browser). Open from the home-screen icon. |
| "new row violates row-level security" | The setup SQL was not run fully — run `supabase-setup.sql` again. |
| No email | EmailJS keys in `config.js`, alert email in Car & Settings, and "Email me for every new log" ticked. Check spam. |
