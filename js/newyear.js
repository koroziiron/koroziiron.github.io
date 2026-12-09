// Новогоднее оформление: снег, еловые лапы на фоне, гирлянда вокруг расписания
(function(){
  function rng(seed){ var h=seed|0||1; return function(){ h^=h<<13; h^=h>>>17; h^=h<<5; return ((h>>>0)%10000)/10000; }; }
  var NS='http://www.w3.org/2000/svg';
  function mk(tag,attrs,parent){ var e=document.createElementNS(NS,tag); for(var k in attrs) e.setAttribute(k,attrs[k]); if(parent) parent.appendChild(e); return e; }

  // ---- еловые лапы ----
  function fir(cls, seed){
    var W=520,H=380, r=rng(seed);
    var svg=mk('svg',{viewBox:'0 0 '+W+' '+H,width:W,height:H,class:'ny-fir '+cls});
    var greens=['#143d27','#1b5233','#226b41','#2c8450'];
    var defs=mk('defs',{},svg);
    // ствол-ветка по кривой от угла
    function branch(x0,y0,ang,len,depth){
      var x=x0,y=y0, step=7;
      var n=Math.floor(len/step);
      for(var i=0;i<n;i++){
        var a=ang+Math.sin(i*.35+seed)*.05;
        var nx=x+Math.cos(a)*step, ny=y+Math.sin(a)*step;
        var thick=Math.max(1,(1-i/n)*4.5);
        mk('line',{x1:x,y1:y,x2:nx,y2:ny,stroke:'#3a2a1c','stroke-width':thick,'stroke-linecap':'round'},svg);
        // хвоя: пучки штрихов по обе стороны
        var needles=(depth===0?7:5);
        var L=(1-i/n)*(depth===0?34:22)+8;
        for(var k=0;k<needles;k++){
          var side=k%2?1:-1;
          var na=a+side*(.55+r()*.7);
          var l=L*(.55+r()*.6);
          mk('line',{x1:nx,y1:ny,x2:nx+Math.cos(na)*l,y2:ny+Math.sin(na)*l,
            stroke:greens[Math.floor(r()*greens.length)],'stroke-width':1.6+r()*1.2,'stroke-linecap':'round'},svg);
        }
        if(depth===0 && i>4 && i%6===0 && r()<.9) branch(nx,ny,a+(r()<.5?-1:1)*(.7+r()*.4),len*.38*(1-i/n)+30,1);
        x=nx;y=ny;
      }
      return [x,y];
    }
    branch(0,20,.42,430,0);
    branch(10,0,1.05,330,0);
    // шарики и шишки
    var balls=[['#e04b4b',9],['#f2c14e',8],['#4fa8e8',8],['#ec6fb0',7],['#e04b4b',7],['#f2c14e',9]];
    balls.forEach(function(b,i){
      var x=70+i*62+r()*30, y=40+Math.sin(i*1.3)*30+i*28*(r()+.4);
      mk('circle',{cx:x,cy:y,r:b[1],fill:b[0]},svg);
      mk('circle',{cx:x-b[1]*.3,cy:y-b[1]*.3,r:b[1]*.28,fill:'rgba(255,255,255,.7)'},svg);
      mk('rect',{x:x-2,y:y-b[1]-3,width:4,height:4,fill:'#c9a24a',rx:1},svg);
    });
    // снег на лапах
    for(var i=0;i<26;i++){
      var sx=r()*W*.8, sy=r()*H*.7;
      mk('ellipse',{cx:sx,cy:sy,rx:4+r()*7,ry:1.6+r()*2,fill:'rgba(255,255,255,.78)'},svg);
    }
    document.body.appendChild(svg);
  }
  fir('tl',7); fir('tr',19); fir('bl',31); fir('br',43);

  // ---- снег ----
  var cv=document.createElement('canvas'); cv.id='ny-snow'; document.body.appendChild(cv);
  var cx=cv.getContext('2d'), flakes=[], W=0,H=0, reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
  function resize(){ var d=Math.min(devicePixelRatio||1,2); W=innerWidth;H=innerHeight; cv.width=W*d;cv.height=H*d; cx.setTransform(d,0,0,d,0,0);
    var cnt=Math.round(W*H/9000); while(flakes.length<cnt) flakes.push(nf(true)); flakes.length=cnt; }
  function nf(init){ var z=Math.random(); return {x:Math.random()*W,y:init?Math.random()*H:-10,z:z,r:.8+z*3,vy:.35+z*1.3,ph:Math.random()*6.28,sw:.3+Math.random()*.8}; }
  function draw(){
    cx.clearRect(0,0,W,H);
    var light=document.documentElement.dataset.theme==='light';
    cx.fillStyle=light?'rgba(255,255,255,.95)':'rgba(255,255,255,.85)';
    cx.shadowColor=light?'rgba(80,120,190,.7)':'rgba(180,210,255,.6)'; cx.shadowBlur=light?3:4;
    for(var f of flakes){
      f.ph+=.012; f.y+=f.vy; f.x+=Math.sin(f.ph)*f.sw+.15;
      if(f.y>H+10||f.x>W+10){ Object.assign(f,nf(false)); f.x=Math.random()*W; }
      if(f.x<-10) f.x=W+10;
      cx.globalAlpha=.45+f.z*.55; cx.beginPath(); cx.arc(f.x,f.y,f.r,0,6.283); cx.fill();
    }
    cx.globalAlpha=1;
    if(!reduce) requestAnimationFrame(draw);
  }
  addEventListener('resize',resize); resize(); draw();

  // ---- гирлянда вокруг расписания ----
  var panel=document.querySelector('.raids-panel');
  if(!panel) return;
  var colors=['#e04b4b','#f2c14e','#43b06a','#4fa8e8','#ec6fb0'];
  function garland(){
    var old=panel.querySelector('.ny-garland'); if(old) old.remove();
    var cs=getComputedStyle(panel); if(cs.position==='static') panel.style.position='relative';
    var w=panel.offsetWidth, h=panel.offsetHeight, P=14;     // отступ наружу
    var svg=mk('svg',{class:'ny-garland',width:w+2*P,height:h+2*P+20,viewBox:'0 0 '+(w+2*P)+' '+(h+2*P+20)},panel);
    svg.style.left=(-P)+"px"; svg.style.top=(-P-10)+"px"; svg.style.position='absolute';
    // точки провода по периметру с провисанием сверху и снизу
    var pts=[], x0=P-8, y0=P+2, x1=P+w+8, y1=P+18+h, swag=Math.max(2,Math.round(w/190)), sag=12;
    function edge(ax,ay,bx,by,sagY,n){ for(var i=0;i<=n;i++){ var t=i/n, q=(t*swag)%1; var dy=sagY*Math.sin(Math.PI*q);
        pts.push([ax+(bx-ax)*t, ay+(by-ay)*t+dy]); } }
    edge(x0,y0,x1,y0,sag,swag*14);                 // верх →
    edge(x1,y0,x1,y1,0,22);                        // право ↓
    edge(x1,y1,x0,y1,sag,swag*14);                 // низ ←
    edge(x0,y1,x0,y0,0,22);                        // лево ↑
    mk('path',{class:'wire',d:'M'+pts.map(function(p){return p[0].toFixed(1)+' '+p[1].toFixed(1)}).join(' L')},svg);
    // лампочки через равные интервалы длины
    var acc=0, gap=30, idx=0, next=gap/2;
    for(var i=1;i<pts.length;i++){
      var dx=pts[i][0]-pts[i-1][0], dy=pts[i][1]-pts[i-1][1], d=Math.hypot(dx,dy);
      while(acc+d>=next){
        var t=(next-acc)/d, bx=pts[i-1][0]+dx*t, by=pts[i-1][1]+dy*t;
        var nx=-dy/d, ny=dx/d;              // нормаль; лампочки висят снаружи
        var side=(by<(y0+y1)/2&&Math.abs(bx-x0)>1&&Math.abs(bx-x1)>1)?0:1;
        var ox=0, oy=7;
        if(Math.abs(bx-x0)<1.5){ox=-7;oy=0} else if(Math.abs(bx-x1)<1.5){ox=7;oy=0} else if(by>(y0+y1)/2){oy=7}
        var col=colors[idx%colors.length], g='g'+(idx%4+1);
        mk('line',{x1:bx,y1:by,x2:bx+ox*.6,y2:by+oy*.6,stroke:'#0d2a1a','stroke-width':2},svg);
        var gp=mk('g',{class:'bulb '+g},svg);
        mk('circle',{cx:bx+ox,cy:by+oy,r:11,fill:col,opacity:.25,class:'halo '+g},svg);
        mk('ellipse',{cx:bx+ox,cy:by+oy,rx:3.8,ry:5.2,fill:col},gp);
        mk('ellipse',{cx:bx+ox-1,cy:by+oy-1.6,rx:1,ry:1.6,fill:'rgba(255,255,255,.75)'},gp);
        idx++; next+=gap;
      }
      acc+=d;
    }
  }
  var last='';
  function sync(){ var k=panel.offsetWidth+'x'+panel.offsetHeight; if(k===last) return; last=k;
    var old=panel.querySelector('.ny-garland'); if(!panel.offsetWidth){ if(old) old.remove(); return; } garland(); }
  if(panel){ if(window.ResizeObserver) new ResizeObserver(function(){ clearTimeout(sync._t); sync._t=setTimeout(sync,120); }).observe(panel);
    sync(); if(document.fonts&&document.fonts.ready) document.fonts.ready.then(function(){ last=''; sync(); }); }
})();
