import { Link } from 'react-router-dom';
import './Dashboard.css';

function Dashboard() {
  return (
    <main className="dashboard">

      <section className="hero">
        <p className="eyebrow">ELECTOR SERVICES</p>

        <h1>
          Verify your electoral record
          <br />
          before election day.
        </h1>

        <p className="hero-description">
          Confirm your electoral details and complete pre-election
          identity verification to help reduce verification time at
          the polling station.
        </p>

        <div className="hero-actions">
          <Link to="/verify" className="primary-btn">
            Start Verification
          </Link>

          <Link to="/electoral-roll" className="secondary-btn">
            Check Electoral Roll
          </Link>
        </div>
      </section>

      <section className="info-section">

        <div className="info-card">
          <span className="step-number">01</span>
          <h3>Find your record</h3>
          <p>
            Locate your electoral record using your EPIC number
            or an available search method.
          </p>
        </div>

        <div className="info-card">
          <span className="step-number">02</span>
          <h3>Verify your identity</h3>
          <p>
            Confirm your details using an authorised supporting
            identity credential.
          </p>
        </div>

        <div className="info-card">
          <span className="step-number">03</span>
          <h3>Complete verification</h3>
          <p>
            Complete supplementary face and liveness verification
            where applicable.
          </p>
        </div>

      </section>

      <section className="notice">
        <strong>Important:</strong>
        <p>
          This platform is intended to assist with pre-election
          verification. It does not independently determine an
          elector's eligibility to vote. Cases requiring further
          verification may be referred to the appropriate election
          official.
        </p>
      </section>

    </main>
  );
}

export default Dashboard;