import { useNavigate } from 'react-router-dom'
import { useAuth } from '../lib/auth'
import CSRDashboard from '../pages/CSRDashboard'
import { Avatar, Icon, ThemeButton } from './Nav'

export default function CSRLayout(){
 const {profile,signOut}=useAuth()
 const navigate=useNavigate()
 return <div className="ops-shell employee-ops-shell role-theme-coordinator">
  <aside className="ops-sidebar">
   <div className="ops-brand"><img className="ops-brand-logo" src={`${import.meta.env.BASE_URL}AHBA%20LOGO%20TRANSPARENT.png`} alt="AHBA Development"/><div className="ops-brand-copy"><strong>AHBA Workspace</strong><span>Customer Service Portal</span></div></div>
   <div className="ops-workspace-label">CUSTOMER SERVICE</div>
   <nav className="ops-nav"><div className="ops-nav-group"><div className="ops-nav-heading">My workspace</div><div className="ops-nav-link active"><span className="ops-nav-icon"><Icon name="chart"/></span><span className="ops-nav-label">Daily performance</span></div></div></nav>
   <div className="ops-sidebar-bottom"><div className="ops-profile"><Avatar name={profile?.full_name} email={profile?.email}/><div className="ops-profile-copy"><strong>{profile?.full_name||profile?.email}</strong><span>CSR · Customer Service</span></div><ThemeButton/><button className="ops-icon-button" onClick={async()=>{await signOut();navigate('/',{replace:true})}} title="Sign out" aria-label="Sign out"><Icon name="out"/></button></div></div>
  </aside>
  <main className="ops-main"><header className="ops-topbar"><div className="ops-breadcrumb"><span>AHBA WORKSPACE</span><span className="ops-breadcrumb-divider">/</span><strong>Daily performance</strong></div><div className="ops-topbar-right"><span className="ops-status-dot"/><span className="ops-status-label">Workspace connected</span><span className="ops-role-pill">CSR Portal</span></div></header>
   <div className="ops-page employee-ops-page"><CSRDashboard/><footer className="emp-footer"><span>AHBA Development</span><span>Customer Service · Daily Performance</span></footer></div>
  </main>
 </div>
}