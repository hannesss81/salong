// Pricing & dynamic behaviors
const pricingDataUrl = 'pricing.json';

const state = {
  data: [],
  categories: [],
  activeCategory: 'Kõik'
};

function $(sel, ctx=document){ return ctx.querySelector(sel); }
function $all(sel, ctx=document){ return [...ctx.querySelectorAll(sel)]; }

async function fetchPricing(){
  try {
    const res = await fetch(pricingDataUrl);
    if(!res.ok) throw new Error('Pricing data load failed');
    const json = await res.json();
    // Data uses 'categories' arrays only; no legacy single category support.
    state.data = json.services;
    const allCats = state.data.flatMap(s => Array.isArray(s.categories) ? s.categories : []);
    state.categories = Array.from(new Set(allCats));
    renderCategoryTabs();
    renderServices();
  } catch(err){
    console.error(err);
    $('#pricing-container').innerHTML = '<p class="error">Hinnakirja laadimine ebaõnnestus.</p>';
  }
}

function renderCategoryTabs(){
  const wrapper = $('.pricing-filters');
  wrapper.innerHTML = '';
  const allBtn = createTabButton('Kõik');
  wrapper.appendChild(allBtn);
  state.categories.forEach(cat => wrapper.appendChild(createTabButton(cat)));
}

function createTabButton(label){
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('role','tab');
  btn.setAttribute('aria-selected', label === state.activeCategory ? 'true' : 'false');
  btn.textContent = label;
  btn.addEventListener('click', () => {
    state.activeCategory = label;
    $all('.pricing-filters button').forEach(b => b.setAttribute('aria-selected','false'));
    btn.setAttribute('aria-selected','true');
    renderServices();
  });
  return btn;
}

function renderServices(){
  const container = $('#pricing-container');
  container.innerHTML = '';
  const filtered = state.activeCategory === 'Kõik'
    ? state.data
    : state.data.filter(s => Array.isArray(s.categories) && s.categories.includes(state.activeCategory));
  filtered.forEach(service => container.appendChild(serviceCard(service)));
  if(filtered.length === 0){
    container.innerHTML = '<p class="empty">Kategoorias pole hetkel teenuseid.</p>';
  }
}

function serviceCard(service){
  const card = document.createElement('article');
  card.className = 'service-card';
  const hasDesc = service.description && service.description.length > 0;
  const isLongDesc = hasDesc && service.description.length > 80;
  const bookable = service.id && service.duration > 0 && service.bookable !== false;
  const bookingOpen = !(window.PARGI_BOOKING && window.PARGI_BOOKING.bookingOpen === false);

  if (service.new) card.classList.add('service-card--new');

  card.innerHTML = `
    ${service.new ? '<span class="badge-new">Uus</span>' : ''}
    <div class="service-top">
      <h3>${service.name}</h3>
      <span class="price">${formatPrice(service.price)}</span>
    </div>
    ${bookable ? `<div class="service-book">
      <span class="service-duration">${formatDuration(service.duration)}</span>
      ${bookingOpen ? `<a class="service-book-link" href="/broneeri/?teenus=${encodeURIComponent(service.id)}">Broneeri</a>` : ''}
    </div>` : ''}
    ${hasDesc ? `
      <div class="service-desc-wrap${isLongDesc ? ' collapsed' : ''}">
        <p class="service-desc">${service.description}</p>
        ${isLongDesc ? '<button class="desc-toggle" aria-expanded="false">Loe rohkem</button>' : ''}
      </div>
    ` : ''}
  `;

  // Add toggle functionality for long descriptions
  if (isLongDesc) {
    const toggle = card.querySelector('.desc-toggle');
    const wrap = card.querySelector('.service-desc-wrap');
    toggle.addEventListener('click', () => {
      const expanded = wrap.classList.toggle('collapsed');
      toggle.textContent = expanded ? 'Loe rohkem' : 'Näita vähem';
      toggle.setAttribute('aria-expanded', !expanded);
    });
  }

  return card;
}

function formatDuration(min){
  const h = Math.floor(min / 60), m = min % 60;
  return (h ? h + ' h' : '') + (h && m ? ' ' : '') + (m ? m + ' min' : '');
}

function formatPrice(v){ return new Intl.NumberFormat('et-EE',{ style:'currency', currency:'EUR', minimumFractionDigits:0 }).format(v); }

function setYear(){
  const yEl = document.getElementById('year');
  yEl.textContent = new Date().getFullYear();
}

// Header scroll effect
function initHeaderScroll() {
  const header = document.querySelector('.site-header');
  let lastScroll = 0;

  window.addEventListener('scroll', () => {
    const currentScroll = window.pageYOffset;
    if (currentScroll > 50) {
      header.classList.add('scrolled');
    } else {
      header.classList.remove('scrolled');
    }
    lastScroll = currentScroll;
  }, { passive: true });
}

// Reveal animations on scroll
function initRevealAnimations() {
  const reveals = document.querySelectorAll('.reveal');

  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('visible');
        observer.unobserve(entry.target);
      }
    });
  }, {
    threshold: 0.1,
    rootMargin: '0px 0px -50px 0px'
  });

  reveals.forEach(el => observer.observe(el));
}

/**
 * Before online booking opens, the "Broneeri aeg" buttons scroll to the booking section, which
 * offers phone, WhatsApp and e-mail instead of the booking page.
 */
function applyBookingState(){
  if (!(window.PARGI_BOOKING && window.PARGI_BOOKING.bookingOpen === false)) return;
  document.querySelectorAll('a[href="/broneeri/"]').forEach(a => { a.setAttribute('href', '#broneerimine'); });
  const intro = document.querySelector('#broneerimine .intro');
  if (intro) intro.textContent = 'Veebibroneerimine avatakse peagi. Seni saad aja kokku leppida telefoni, WhatsAppi või e-posti teel.';
  const box = document.querySelector('#broneerimine .booking-cta-box');
  if (box) {
    box.innerHTML = '<div class="hero-actions"><a class="cta accent" href="tel:+37255697525">Helista 5569 7525</a>' +
      '<a class="cta outline whatsapp" href="https://wa.me/37255697525" rel="noopener" target="_blank">WhatsApp</a>' +
      '<a class="cta outline" href="mailto:info@pargiilustuudio.eu?subject=Broneeringusoov">info@pargiilustuudio.eu</a></div>';
  }
}

/** Keeps --header-h equal to the sticky header's height, so jump links don't land under it. */
function initHeaderOffset(){
  const header = document.querySelector('.site-header');
  if (!header) return;
  const set = () => document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px');
  set();
  if ('ResizeObserver' in window) new ResizeObserver(set).observe(header);
  else window.addEventListener('resize', set);
}

window.addEventListener('DOMContentLoaded', () => {
  initHeaderOffset();
  applyBookingState();
  fetchPricing();
  setYear();
  initHeaderScroll();
  initRevealAnimations();

  // The site used to install an offline cache (service worker) that could keep showing
  // outdated pages. Remove it for anyone who still has it; sw.js now deletes itself too.
  if('serviceWorker' in navigator){
    navigator.serviceWorker.getRegistrations()
      .then(regs => regs.forEach(r => r.unregister()))
      .catch(() => {});
  }
});
