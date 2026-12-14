# Demo event data: Dunebridge Tech Summit 2027

Made-up data for the Event Concierge RAG demo. The event, venue, people and companies are all fictional. Drop this folder into the repo as `data/`.

| File | What it holds | How the app uses it |
| --- | --- | --- |
| `agenda.csv` | 22 sessions over 17 and 18 March 2027: time, title, track, room, speaker IDs, description | Ingested for search, and read directly by the `find_sessions` tool |
| `speakers.md` | 12 speakers with role, company, bio and their session IDs | Ingested; one chunk per speaker |
| `exhibitors.csv` | 25 exhibitors with category, hall, booth and description | Ingested; one chunk per exhibitor |
| `faqs.md` | 15 FAQs in English, plus 3 of them in Arabic | Ingested; one chunk per question |
| `venue-guide.pdf` | 2-page venue guide: getting there, entrances, rooms and capacities, booths, safety | Ingested from PDF to show PDF parsing |

Facts that cross files, handy for the eval questions on Thursday:
- Lunch, prayer rooms, the Startup Stage and Startup Alley are all in Hall B.
- Registration, the Help Desk, cloakroom and first aid are in the Entrance 1 lobby.
- Parking is P1 next to Entrance 1, AED 30 a day, free for VIP.
- Workshops (D1-09, D2-08) need registration in the event app and have 30 seats.
- The Arabic FAQs repeat the English opening hours, parking and prayer room answers, so an Arabic question can be checked against both.

Things the data deliberately does not cover, for the "I don't know" questions: hotel recommendations, the exact menu, ticket prices for next year, and speaker contact details.

All times are Gulf Standard Time, 24-hour.
