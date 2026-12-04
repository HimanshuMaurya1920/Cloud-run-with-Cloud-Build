import './globals.css';

export const metadata = {
  title: 'Cloud Run CRUD',
  description: 'Next.js + Express + MongoDB Atlas CRUD on GCP Cloud Run',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
