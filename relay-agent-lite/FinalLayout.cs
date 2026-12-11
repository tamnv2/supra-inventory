using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace SupraAgentLite {
    internal sealed partial class MainForm {
        // Owner-approved E542 neutral palette. Use color only for primary
        // actions, destructive action and the small readiness indicator.
        private static readonly Color Blue=Color.FromArgb(35,90,145),
            Green=Color.FromArgb(36,97,63),Amber=Color.FromArgb(139,88,30),Red=Color.FromArgb(165,44,48),
            Surface=Color.FromArgb(244,245,247),Border=Color.FromArgb(213,218,224),Ink=Color.FromArgb(32,37,43),
            Muted=Color.FromArgb(97,107,119),Selection=Color.FromArgb(231,239,248);
        private readonly Label readinessDot=new Label{Text="●",AutoSize=true,Margin=new Padding(0,4,5,0)};
        private readonly Label emptyRoster=new Label{Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleCenter,ForeColor=Muted,BackColor=Color.White,BorderStyle=BorderStyle.FixedSingle};
        private static Label Heading(string text,int size=11) => new Label{Text=text,AutoSize=true,Font=new Font("Segoe UI",size,FontStyle.Bold),ForeColor=Ink,Margin=new Padding(0,2,8,8)};
        private static FlowLayoutPanel Strip() => new FlowLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,WrapContents=true,Padding=new Padding(6),Margin=Padding.Empty,BackColor=Color.Transparent};
        private static void Style(Button b,Color color,bool outline=false){
            b.AutoSize=true;b.Height=34;b.MinimumSize=new Size(0,34);b.Padding=new Padding(8,0,8,0);
            b.Margin=new Padding(3,2,3,2);b.FlatStyle=FlatStyle.Flat;b.FlatAppearance.BorderSize=1;
            b.FlatAppearance.BorderColor=outline?(color==Red?Color.FromArgb(200,164,166):Color.FromArgb(198,205,213)):color;
            b.BackColor=outline?Color.White:color;b.ForeColor=outline?(color==Red?Red:Ink):Color.White;
            b.Font=new Font("Segoe UI",9.5f,FontStyle.Regular);b.UseVisualStyleBackColor=false;
        }
        private static TableLayoutPanel Card(int rows=2){
            var t=new TableLayoutPanel{ColumnCount=1,RowCount=rows,Dock=DockStyle.Fill,BackColor=Color.White,Padding=new Padding(13,10,13,10),Margin=new Padding(5),AutoSize=false,CellBorderStyle=TableLayoutPanelCellBorderStyle.Single};
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));return t;
        }
        private void BuildFinalLayout(){
            BackColor=Surface;ForeColor=Ink;
            var root=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=1,RowCount=5,BackColor=Surface,Padding=Padding.Empty};
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute,62));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute,128));root.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));Controls.Add(root);
            var header=new TableLayoutPanel{ColumnCount=2,RowCount=1,Dock=DockStyle.Fill,AutoSize=false,BackColor=Color.White,Padding=new Padding(18,7,18,7),Margin=Padding.Empty};
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var brand=Strip();brand.WrapContents=false;brand.Padding=Padding.Empty;
            if(appIcon!=null)brand.Controls.Add(new PictureBox{Image=appIcon.ToBitmap(),SizeMode=PictureBoxSizeMode.Zoom,Size=new Size(48,48),Margin=new Padding(0,0,10,0)});
            var title=Heading("SUPRA Agent",17);title.ForeColor=Ink;title.Margin=new Padding(0,9,6,0);brand.Controls.Add(title);
            var liteTitle=Heading("Lite",17);liteTitle.Font=new Font("Segoe UI",17,FontStyle.Regular);liteTitle.ForeColor=Muted;liteTitle.Margin=new Padding(0,9,0,0);brand.Controls.Add(liteTitle);header.Controls.Add(brand,0,0);
            var headActions=Strip();headActions.FlowDirection=FlowDirection.RightToLeft;headActions.WrapContents=false;headActions.Padding=Padding.Empty;headActions.Anchor=AnchorStyles.Right;Style(exit,Ink,true);Style(logout,Ink,true);
            headActions.Controls.Add(exit);headActions.Controls.Add(logout);var account=Strip();account.Padding=Padding.Empty;identity.ForeColor=Ink;identity.Font=new Font("Segoe UI",9,FontStyle.Bold);identity.MaximumSize=new Size(200,0);identity.Margin=new Padding(4,10,6,0);account.Controls.Add(identity);accountPanel=account;headActions.Controls.Add(accountPanel);header.Controls.Add(headActions,1,0);root.Controls.Add(header,0,0);
            username.Width=150;password.Width=150;input.Width=190;search.Width=180;rosterFilter.Width=120;
            foreach(var tb in new[]{username,password,input,search}){tb.Font=new Font("Segoe UI",10);tb.BorderStyle=BorderStyle.FixedSingle;tb.AutoSize=false;tb.Height=34;}
            input.AccessibleName="Nhập hoặc quét mã Picklist";search.AccessibleName="Tìm nhân sự / thiết bị";
            var auth=Strip();auth.BackColor=Color.White;auth.Padding=new Padding(12,6,12,6);auth.Margin=new Padding(16,12,16,0);
            var loginBar=Strip();loginBar.Padding=Padding.Empty;Add(loginBar,new Label{Text="Tài khoản",AutoSize=true,Margin=new Padding(0,8,4,0)},username,new Label{Text="Mật khẩu / OTP",AutoSize=true,Margin=new Padding(6,8,4,0)},password,login,otp);
            Style(login,Blue);Style(otp,Blue,true);loginPanel=loginBar;auth.Controls.Add(loginPanel);
            root.Controls.Add(auth,0,1);
            var top=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=1,Padding=new Padding(7,4,7,0),Margin=Padding.Empty};
            top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,55));top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,45));
            top.Padding=new Padding(11,7,11,0);
            var pick=Card();pick.RowStyles.Add(new RowStyle(SizeType.AutoSize));pick.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            pick.Controls.Add(Heading("Xử lý Picklist",11),0,0);var entry=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=3,RowCount=1,Margin=Padding.Empty};
            entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));entry.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            entry.Controls.Add(new Label{Text="Picklist:",AutoSize=true,Anchor=AnchorStyles.Left},0,0);input.Dock=DockStyle.Fill;input.Margin=new Padding(5,2,5,0);input.Dock=DockStyle.Top;entry.Controls.Add(input,1,0);Style(submit,Blue);submit.Anchor=AnchorStyles.Top|AnchorStyles.Right;entry.Controls.Add(submit,2,0);pick.Controls.Add(entry,0,1);top.Controls.Add(pick,0,0);
            var state=Card();state.RowStyles.Add(new RowStyle(SizeType.AutoSize));state.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            primaryStatus.Font=new Font("Segoe UI",11,FontStyle.Bold);primaryStatus.Margin=new Padding(0,1,0,4);
            var stateHeading=Strip();stateHeading.Padding=Padding.Empty;stateHeading.WrapContents=false;stateHeading.Controls.Add(readinessDot);stateHeading.Controls.Add(primaryStatus);state.Controls.Add(stateHeading,0,0);
            var stateLine=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=2,Margin=Padding.Empty};
            stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            stateLine.RowStyles.Add(new RowStyle(SizeType.AutoSize));stateLine.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            status.AutoSize=false;status.Dock=DockStyle.Fill;status.AutoEllipsis=true;status.TextAlign=ContentAlignment.MiddleLeft;status.ForeColor=Ink;status.Font=new Font("Segoe UI",9);
            Style(recover,Ink,true);recover.MinimumSize=new Size(0,28);recover.Height=28;recover.Anchor=AnchorStyles.Right;syncStatus.AutoSize=false;syncStatus.Height=22;syncStatus.Dock=DockStyle.Fill;syncStatus.AutoEllipsis=true;syncStatus.ForeColor=Muted;syncStatus.Font=new Font("Segoe UI",9,FontStyle.Regular);
            stateLine.Controls.Add(syncStatus,0,0);stateLine.SetColumnSpan(syncStatus,2);stateLine.Controls.Add(status,0,1);stateLine.Controls.Add(recover,1,1);state.Controls.Add(stateLine,0,1);top.Controls.Add(state,1,0);root.Controls.Add(top,0,2);
            var devices=Card(3);devices.Margin=new Padding(16,12,16,12);devices.Padding=new Padding(12,10,12,10);
            devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            devices.Controls.Add(Heading("Danh sách thiết bị",11),0,0);
            var filter=Strip();filter.Padding=Padding.Empty;rosterFilter.Items.AddRange(new object[]{"Tất cả","PDA Picker","Agent Stable","Agent Lite","Web","PDA khác"});rosterFilter.SelectedIndex=0;
            Style(refresh,Ink,true);Style(call,Ink,true);Style(chat,Ink,true);Style(end,Ink,true);Style(kick,Red,true);Style(unlock,Ink,true);
            Add(filter,search,rosterFilter,refresh,call,chat,end,kick,unlock);devices.Controls.Add(filter,0,1);
            roster.EnableHeadersVisualStyles=false;roster.BorderStyle=BorderStyle.FixedSingle;roster.GridColor=Border;roster.BackgroundColor=Color.White;
            roster.ColumnHeadersHeight=34;roster.ColumnHeadersHeightSizeMode=DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            roster.ColumnHeadersDefaultCellStyle.BackColor=Color.FromArgb(238,240,243);roster.ColumnHeadersDefaultCellStyle.ForeColor=Color.FromArgb(63,73,84);
            roster.ColumnHeadersDefaultCellStyle.Font=new Font("Segoe UI",9,FontStyle.Bold);
            roster.DefaultCellStyle.ForeColor=Ink;roster.DefaultCellStyle.BackColor=Color.White;roster.DefaultCellStyle.SelectionBackColor=Selection;roster.DefaultCellStyle.SelectionForeColor=Ink;
            roster.DefaultCellStyle.Font=new Font("Segoe UI",9);roster.CellBorderStyle=DataGridViewCellBorderStyle.SingleHorizontal;roster.ScrollBars=ScrollBars.Both;
            roster.AlternatingRowsDefaultCellStyle.BackColor=Color.FromArgb(250,251,252);roster.RowTemplate.Height=34;roster.AllowUserToResizeRows=false;
            var rosterArea=new Panel{Dock=DockStyle.Fill,Margin=Padding.Empty,BackColor=Color.White};
            rosterArea.Controls.Add(roster);rosterArea.Controls.Add(emptyRoster);emptyRoster.BringToFront();
            devices.Controls.Add(rosterArea,0,2);root.Controls.Add(devices,0,3);
            var footer=new TableLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,ColumnCount=2,RowCount=1,BackColor=Color.White,Padding=new Padding(17,5,17,5),Margin=Padding.Empty};
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            startup.Margin=new Padding(0,9,18,0);startup.Anchor=AnchorStyles.Left;startup.Font=new Font("Segoe UI",9);
            footer.Controls.Add(startup,0,0);
            var footerActions=Strip();footerActions.Padding=Padding.Empty;footerActions.WrapContents=false;Style(update,Ink,true);Style(logs,Ink,true);
            Add(footerActions,update,logs,new Label{Text="Phiên bản: "+LiteApi.ClientVersion,ForeColor=Muted,AutoSize=true,Margin=new Padding(7,9,0,0),Font=new Font("Segoe UI",9)});
            footer.Controls.Add(footerActions,1,0);root.Controls.Add(footer,0,4);
        }
        private void UpdateFinalLayoutState(bool logged){
            readinessDot.ForeColor=!logged?Color.FromArgb(163,169,175):ready?Green:Amber;
            primaryStatus.ForeColor=Ink;
            bool hasRoster=logged&&rosterSignature!="";
            roster.Visible=hasRoster;
            emptyRoster.Text=!logged?"Đăng nhập để xem danh sách thiết bị":"Chưa có danh sách thiết bị";
            emptyRoster.Visible=!hasRoster;
        }
        internal bool FinalLayoutSelfTest(){
            return BackColor==Surface&&submit.BackColor==Blue&&submit.ForeColor==Color.White&&
                kick.BackColor==Color.White&&kick.ForeColor==Red&&kick.FlatAppearance.BorderSize==1&&
                call.BackColor==Color.White&&logout.BackColor==Color.White&&roster.RowTemplate.Height==34&&
                roster.ColumnHeadersHeight==34&&roster.Columns.Cast<DataGridViewColumn>().Sum(c=>c.MinimumWidth)>=1050&&
                roster.DefaultCellStyle.SelectionBackColor==Selection&&MinimumSize.Width==850&&MinimumSize.Height==550;
        }
        private async Task UnlockPicker(){
            if(api.Session==null||busyAuth||busyRoster||busyUpdate)return;
            var instance=api.Session.Instance;busyRoster=true;Buttons();
            try{
                var result=await api.Relay("locks");if(LocalState.Get(result,"status")!="OK")throw new ApiException(0,"LOCK_LIST_UNAVAILABLE");
                var rows=((System.Collections.IEnumerable)result["rows"]).Cast<object>().Select(LocalState.Map).Where(r=>r!=null).ToList();
                if(rows.Count==0){status.Text="Không có Picker đang bị khóa";return;}
                using(var dialog=new Form{Text="Mở khóa Picker",Size=new Size(660,380),MinimumSize=new Size(520,300),StartPosition=FormStartPosition.CenterParent,Font=Font,BackColor=Surface}){
                    var grid=Grid();grid.Columns.Add("User","Tài khoản Picker");grid.Columns.Add("Level","Mức khóa");grid.Columns.Add("Until","Tự mở khóa lúc");grid.RowTemplate.Height=32;
                    foreach(var r in rows){if(!long.TryParse(LocalState.Get(r,"locked_until_ms"),out var until)||until<=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())continue;
                        var i=grid.Rows.Add(LocalState.Get(r,"user_id"),LocalState.Get(r,"lock_level"),DateTimeOffset.FromUnixTimeMilliseconds(until).ToLocalTime().ToString("dd/MM/yyyy HH:mm"));grid.Rows[i].Tag=r;}
                    var bar=Strip();bar.Dock=DockStyle.Bottom;var ok=new Button{Text="Mở khóa đã chọn",DialogResult=DialogResult.OK};Style(ok,Blue);bar.Controls.Add(ok);
                    dialog.Controls.Add(grid);dialog.Controls.Add(bar);dialog.AcceptButton=ok;
                    if(dialog.ShowDialog(this)!=DialogResult.OK||!(grid.CurrentRow?.Tag is Dictionary<string,object> chosen)||api.Session?.Instance!=instance)return;
                    if(MessageBox.Show(this,"Mở khóa ngay cho Picker "+LocalState.Get(chosen,"user_id")+"?","Xác nhận",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes||api.Session?.Instance!=instance)return;
                    var response=await api.Relay("unlock",new{key=LocalState.Get(chosen,"key"),update_time=LocalState.Get(chosen,"update_time")});
                    if(LocalState.Get(response,"status")!="OK")throw new ApiException(0,"UNLOCK_"+LocalState.Get(response,"status"));
                    status.Text="Đã mở khóa Picker";
                }
            }finally{busyRoster=false;Buttons();}
        }
    }
}
