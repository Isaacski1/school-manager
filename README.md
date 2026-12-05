<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://www.schoolmanagergh.com/logo.png" />
</div>

# School Manager GH

A multi-tenant SaaS school management platform built for private basic and preparatory schools in Ghana. School Manager GH helps administrators and teachers streamline daily operations, student and staff records, fee tracking, and parent communication in one centralized workspace.

## Key Features

- **Multi-Tenant School Workspaces:** Isolated school configuration, academic term setup, and role-based access for administrators and teachers.
- **Student & Staff Management:** Organize student profiles, class rosters, and teacher assignments cleanly.
- **Fee & Billing Tracking:** Monitor tuition payments, balances, and subscription billing workflows (with payment integration support).
- **Parent & Guardian Notifications:** Send timely updates and SMS notifications regarding school events and fees.
- **Dedicated Dashboards:** Tailored views for school administrators and classroom teachers.

## Tech Stack

- **Frontend:** Modern web UI (HTML/CSS/JavaScript / React & Tailwind CSS)
- **Backend & Database:** Node.js / Express.js & Firebase (Firestore, Auth, Hosting)
- **Payments & Messaging:** Paystack & SMS notification integration

## Live Platform

- **Website:** [https://www.schoolmanagergh.com](https://www.schoolmanagergh.com)

## Getting Started

1. Clone the repository:
   ```bash
   git clone [https://github.com/Isaacski1/school-manager-gh.git](https://github.com/Isaacski1/school-manager-gh.git)
   cd school-manager-gh

   Here is a clean, ready-to-paste `README.md` description tailored for **School Manager GH**. Adjust any stack or feature details to match your exact current repository setup.

```markdown
# School Manager GH

A multi-tenant SaaS school management platform built for private basic and preparatory schools in Ghana. School Manager GH helps administrators and teachers streamline daily operations, student and staff records, fee tracking, and parent communication in one centralized workspace.

## Key Features

- **Multi-Tenant School Workspaces:** Isolated school configuration, academic term setup, and role-based access for administrators and teachers.
- **Student & Staff Management:** Organize student profiles, class rosters, and teacher assignments cleanly.
- **Fee & Billing Tracking:** Monitor tuition payments, balances, and subscription billing workflows (with payment integration support).
- **Parent & Guardian Notifications:** Send timely updates and SMS notifications regarding school events and fees.
- **Dedicated Dashboards:** Tailored views for school administrators and classroom teachers.

## Tech Stack

- **Frontend:** Modern web UI (HTML/CSS/JavaScript / React & Tailwind CSS)
- **Backend & Database:** Node.js / Express.js & Firebase (Firestore, Auth, Hosting)
- **Payments & Messaging:** Paystack & SMS notification integration

## Live Platform

- **Website:** [https://www.schoolmanagergh.com](https://www.schoolmanagergh.com)

## Getting Started

1. Clone the repository:
   ```bash
   git clone [https://github.com/Isaacski1/school-manager-gh.git](https://github.com/Isaacski1/school-manager-gh.git)
   cd school-manager-gh

```

2. Install dependencies:
```bash
npm install

```


3. Configure your environment variables (`.env`) for Firebase, backend API endpoints, payments, and messaging services.
4. Start the development server:
```bash
npm run dev

```



## Author

Built and maintained by **Isaac Krampah** (**Isaacski**).

```

<FollowUp label="Want me to expand this into a full README with architecture and setup sections?" query="Expand this School Manager GH GitHub README with detailed architecture, environment variables, and deployment instructions."/>

```
2. Login as super admin -> Access `/super-admin/schools`
3. Create a new school -> Verify school document created
4. Create school admin -> Verify user created and can login
5. Login as school admin -> Verify can only access school data
6. Deactivate school -> Verify school admin access blocked
