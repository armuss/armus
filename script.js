document.querySelectorAll('[data-scroll]').forEach(btn=>{
  btn.addEventListener('click',()=>document.querySelector(btn.dataset.scroll)?.scrollIntoView({behavior:'smooth'}));
});
document.querySelectorAll('.filter').forEach(btn=>{
  btn.addEventListener('click',()=>{
    btn.classList.toggle('active');
  });
});

// Scroll-triggered reveal: elements marked .reveal fade/slide in once
// they enter the viewport (desktop), or get scrubbed 1:1 with the
// scroll gesture itself on a phone (see armusInitScrollScrubReveal).
function armusInitScrollReveal(){
  const targets=document.querySelectorAll('.reveal');
  if(!targets.length)return;
  const reduceMotion=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(reduceMotion||!('IntersectionObserver' in window)){
    targets.forEach(el=>el.classList.add('in-view'));
    return;
  }
  const isMobile=window.matchMedia('(max-width: 900px)').matches;
  if(isMobile){
    armusInitScrollScrubReveal(targets);
    return;
  }
  const observer=new IntersectionObserver(entries=>{
    entries.forEach(entry=>{
      if(entry.isIntersecting){
        entry.target.classList.add('in-view');
        observer.unobserve(entry.target);
      }
    });
  },{threshold:0.25,rootMargin:'0px 0px -22% 0px'});
  targets.forEach(el=>observer.observe(el));
}

// Ties each .reveal element's opacity/translateY directly to how far its
// top has crossed a window near the bottom of the viewport, recomputed
// every scroll tick - no fixed duration fighting the gesture: scroll down
// and it rises in lockstep with the finger. It only ever goes forward:
// once something has come in it stays (scrolling back up used to fade the
// red "Yoksa sen hâlâ başlamadın mı?" band and the petrol teacher panel
// out again, and in again on the way down), and once fully in it's handed
// to the .in-view class and no longer followed.
// While it's being scrubbed the element's own CSS transition is switched
// off: with it on, every scroll frame's new value was eased over 0.7s
// behind the finger, which read as a lag and a wobble when changing
// direction.
// Deliberately plain scroll+rAF instead of CSS scroll-driven animations
// (animation-timeline: view()) since that's still unsupported on some
// Android browsers still in real use (notably older Samsung Internet).
function armusInitScrollScrubReveal(targets){
  const list=Array.from(targets);
  const START=0.9;  // element's top at 90% down the viewport -> progress 0
  const END=0.4;    // element's top at 40% down the viewport -> progress 1
  const reached=new WeakMap(); // the furthest each one has come
  let ticking=false;

  function apply(el){
    const vh=window.innerHeight;
    const startY=vh*START;
    const endY=vh*END;
    const top=el.getBoundingClientRect().top;
    let progress=(startY-top)/(startY-endY);
    progress=Math.max(0,Math.min(1,progress));
    const before=reached.get(el);
    if(before!==undefined&&progress<=before)return;
    if(progress>=1){
      finish(el);
      return;
    }
    reached.set(el,progress);
    el.style.transition='none';
    el.style.opacity=String(progress);
    el.style.transform='translate3d(0,'+((1-progress)*36).toFixed(2)+'px,0)';
  }

  // fully in: the class keeps it there, nothing is computed for it again
  function finish(el){
    reached.set(el,1);
    el.classList.add('in-view');
    el.style.opacity='';
    el.style.transform='';
    el.style.transition='';
    nearObserver.unobserve(el);
    active=active.filter(x=>x!==el);
  }

  // Recomputing getBoundingClientRect for every .reveal target on every
  // single scroll frame, for the whole page's lifetime, was real jank on
  // real phones once a page had a dozen-plus of them - most are nowhere
  // near the viewport at any given moment. An IntersectionObserver with a
  // generous rootMargin tracks which ones are close enough to matter
  // (browser-native, no per-frame layout read), so the scroll handler
  // below only ever touches that small active set instead of every
  // target on the page.
  //
  // No synchronous apply() call up front on the full list - deliberately
  // left to the observer's own initial notification (it reports every
  // newly-observed target's current state within the next frame or two,
  // no visible delay). That initial notification is also what makes this
  // correct for a target like .steps' mobile card carousel, where a card
  // can sit well past the viewport's *vertical* threshold yet still be
  // clipped out of view by its own horizontally-scrolling ancestor - the
  // observer accounts for that ancestor clipping, a raw
  // getBoundingClientRect() top does not. Writing an inline style from
  // an upfront getBoundingClientRect() pass would have fought the CSS
  // that intentionally forces those cards to stay opacity:1 at that
  // breakpoint (see .steps article.reveal, styles.css) - skip the pre-
  // call and a card the observer never reports as intersecting simply
  // never gets an inline style, leaving that CSS override in full effect.
  let active=[];
  const nearObserver=new IntersectionObserver(entries=>{
    entries.forEach(entry=>{
      if(entry.isIntersecting){
        if(!active.includes(entry.target))active.push(entry.target);
        apply(entry.target);
      }else{
        active=active.filter(el=>el!==entry.target);
      }
    });
  },{rootMargin:'50% 0px 50% 0px'});
  list.forEach(el=>nearObserver.observe(el));

  function update(){
    ticking=false;
    active.slice().forEach(apply);
  }

  function onScroll(){
    if(ticking||!active.length)return;
    ticking=true;
    requestAnimationFrame(update);
  }

  window.addEventListener('scroll',onScroll,{passive:true});
  window.addEventListener('resize',onScroll);
}

armusInitScrollReveal();

// Hero teacher-stack carousel: 4 persistent card elements cycle through
// the roles left -> main -> right -> hidden(stage) -> left ... every 10s.
// The left and main cards physically slide into the next slot (no content
// swap, so the motion is a smooth transform/opacity glide, not a fade of
// text); the right card fades out as it leaves, and the hidden staging
// card - already holding the next teacher's info - fades in to take the
// left spot. Content is only ever rewritten on a card while it's fully
// hidden (opacity 0), so nothing flashes mid-slide.
function armusInitHeroRotator(){
  const stack=document.querySelector('.teacher-stack');
  if(!stack||typeof TEACHERS==='undefined'||!TEACHERS.length)return;
  const cardEls=Array.from(stack.querySelectorAll('.teacher-card'));

  // The card buttons only got a click handler from fillCard() below, i.e.
  // once a card had rotated out and back in (10s+) - the four cards in
  // the page's HTML had dead "Deneme Dersi Al" buttons until then, and
  // forever with reduced motion (no rotation at all). Wire them to the
  // teacher their portrait already shows (.portrait-<id>).
  function wireCardButton(article,teacherId){
    const btn=article.querySelector('.card-body button');
    if(btn)btn.onclick=function(){
      window.location.href='teacher?teacher='+encodeURIComponent(teacherId);
    };
  }
  cardEls.forEach(article=>{
    const portrait=article.querySelector('.portrait');
    const match=portrait&&portrait.className.match(/portrait-([\w-]+)/);
    if(match&&TEACHERS.some(t=>t.id===match[1]))wireCardButton(article,match[1]);
  });

  if(cardEls.length<4)return;

  const reduceMotion=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // the whole stack is display:none on phones (replaced by
  // .hero-mobile-photo), so there's nothing to animate there
  const isMobile=window.matchMedia('(max-width: 900px)').matches;
  if(reduceMotion||isMobile)return;

  function fillCard(article,teacher){
    const portrait=article.querySelector('.portrait');
    portrait.className='portrait portrait-'+teacher.id;
    portrait.innerHTML=teacher.photo
      ? '<img src="'+teacher.photo+'" alt="">'
      : teacher.initials;
    article.querySelector('.rating').textContent='★ '+teacher.rating;
    article.querySelector('h3').textContent=teacher.name;
    article.querySelector('.role-label').textContent=teacher.role;
    article.querySelector('.tags').innerHTML=teacher.tags.slice(0,3).map(t=>'<span>'+t+'</span>').join('');
    article.querySelector('.price').innerHTML='₺'+teacher.price+' <small>/ ders</small>';
    wireCardButton(article,teacher.id);
  }

  const roles=['left','main','right','stage'];
  // roleOrder[k] = index into cardEls currently holding roles[k]; matches
  // the pos-left/pos-main/pos-right/pos-stage classes already in the HTML.
  let roleOrder=[0,1,2,3];
  let nextTeacherIndex=4%TEACHERS.length;

  function applyRoles(){
    roleOrder.forEach((elIndex,roleIdx)=>{
      const card=cardEls[elIndex];
      card.className='teacher-card pos-'+roles[roleIdx];
      // only the hidden staging card is out of reach - the one that
      // started there used to keep aria-hidden/tabindex=-1 on screen
      const hidden=roles[roleIdx]==='stage';
      if(hidden)card.setAttribute('aria-hidden','true');else card.removeAttribute('aria-hidden');
      const btn=card.querySelector('.card-body button');
      if(btn){if(hidden)btn.setAttribute('tabindex','-1');else btn.removeAttribute('tabindex');}
    });
  }

  setInterval(()=>{
    const outgoingIndex=roleOrder[2]; // currently 'right', about to fade to 'stage'
    roleOrder=[roleOrder[3],roleOrder[0],roleOrder[1],roleOrder[2]];
    applyRoles();
    // wait for the fade-out to finish before swapping its content, so the
    // retiring card never visibly flashes new text while still in view
    setTimeout(()=>{
      fillCard(cardEls[outgoingIndex],TEACHERS[nextTeacherIndex%TEACHERS.length]);
      nextTeacherIndex++;
    },1050);
  },10000);
}
armusInitHeroRotator();
